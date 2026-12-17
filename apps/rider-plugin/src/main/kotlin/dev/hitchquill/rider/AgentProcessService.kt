package dev.hitchquill.rider

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.Disposable
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.project.Project
import com.intellij.util.execution.ParametersListUtil
import java.io.BufferedReader
import java.io.BufferedWriter
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

@Service(Service.Level.PROJECT)
class AgentProcessService(private val project: Project) : Disposable {
    enum class State { STOPPED, STARTING, READY, ERROR }
    data class InlineCompletionRequest(
        val requestId: String,
        val result: CompletableFuture<String>,
    )

    private val log = logger<AgentProcessService>()
    private val updateListeners = CopyOnWriteArrayList<(SessionUpdate) -> Unit>()
    private val stateListeners = CopyOnWriteArrayList<(State, String?) -> Unit>()
    private val pending = ConcurrentHashMap<Long, CompletableFuture<JsonElement>>()
    private val pendingApprovals = ConcurrentHashMap<String, Pair<String, String>>()
    private val requestIds = AtomicLong(1)
    private var process: Process? = null
    private var writer: BufferedWriter? = null
    private var bundledCommand: List<String>? = null
    @Volatile private var state = State.STOPPED

    @Synchronized
    fun start(): Boolean {
        if (process?.isAlive == true) return true
        val workspace = project.basePath ?: return false
        val settings = HitchQuillSettings.getInstance()
        val command = ParametersListUtil.parse(settings.state.daemonCommand)
            .ifEmpty { bundledAgentCommand() }
        publishState(State.STARTING, "Starting ${command.first()}")
        return runCatching {
            val builder = ProcessBuilder(command)
                .directory(Path.of(workspace).toFile())
                .redirectErrorStream(false)
            builder.environment()["HITCHQUILL_PROVIDER_KIND"] = settings.state.providerKind
            // Protocol 0.1 bundled daemons use these legacy aliases; keep both sets
            // until the raw environment contract is removed.
            builder.environment()["HITCHQUILL_PROVIDER"] = settings.state.providerKind
            builder.environment()["HITCHQUILL_LOCAL_SERVER"] = settings.state.localServer
            builder.environment()["HITCHQUILL_LOCAL_ALLOW_EXTERNAL"] =
                settings.state.allowExternalLocalEndpoint.toString()
            builder.environment()["HITCHQUILL_OPENAI_BASE_URL"] = settings.state.baseUrl
            builder.environment()["HITCHQUILL_MODEL"] = settings.state.model
            builder.environment()["HITCHQUILL_MODEL_CONTEXT_WINDOW"] =
                settings.state.manualContextWindow.toString()
            builder.environment()["HITCHQUILL_MODEL_OUTPUT_LIMIT"] =
                settings.state.manualOutputLimit.toString()
            builder.environment()["HITCHQUILL_ALLOW_PROVIDER_SUMMARIES"] =
                settings.state.allowProviderSummaries.toString()
            builder.environment()["HITCHQUILL_APPROVAL_MODE"] = settings.state.approvalMode
            builder.environment()["HITCHQUILL_DATABRICKS_HOST"] = settings.state.databricksHost
            builder.environment()["HITCHQUILL_DATABRICKS_API_SURFACE"] =
                settings.state.databricksApiSurface
            builder.environment()["HITCHQUILL_DATABRICKS_AUTH_TYPE"] =
                settings.state.databricksAuthType
            builder.environment()["DATABRICKS_HOST"] = settings.state.databricksHost
            builder.environment()["DATABRICKS_API_MODE"] = settings.state.databricksApiSurface
            listOf(
                "HITCHQUILL_OPENAI_API_KEY",
                "HITCHQUILL_DATABRICKS_CLIENT_ID",
                "HITCHQUILL_DATABRICKS_CLIENT_SECRET",
                "DATABRICKS_TOKEN",
                "DATABRICKS_CLIENT_ID",
                "DATABRICKS_CLIENT_SECRET",
            ).forEach(builder.environment()::remove)
            settings.apiKey?.takeIf { it.isNotBlank() }?.let {
                builder.environment()["HITCHQUILL_OPENAI_API_KEY"] = it
                if (settings.state.providerKind == "databricks") {
                    builder.environment()["DATABRICKS_TOKEN"] = it
                }
            }
            settings.databricksClientId?.takeIf { it.isNotBlank() }?.let {
                builder.environment()["HITCHQUILL_DATABRICKS_CLIENT_ID"] = it
                builder.environment()["DATABRICKS_CLIENT_ID"] = it
            }
            settings.databricksClientSecret?.takeIf { it.isNotBlank() }?.let {
                builder.environment()["HITCHQUILL_DATABRICKS_CLIENT_SECRET"] = it
                builder.environment()["DATABRICKS_CLIENT_SECRET"] = it
            }
            process = builder.start().also {
                writer = it.outputWriter()
                pumpStdout(it.inputReader())
                pumpStderr(it.errorReader())
                watchExit(it)
            }
            initialize()
            true
        }.getOrElse {
            log.warn("Failed to start HitchQuill agent", it)
            publishState(State.ERROR, it.message ?: "Failed to start HitchQuill agent")
            false
        }
    }

    fun subscribeUpdates(listener: (SessionUpdate) -> Unit): Disposable {
        updateListeners += listener
        return Disposable { updateListeners -= listener }
    }

    fun subscribeState(listener: (State, String?) -> Unit): Disposable {
        stateListeners += listener
        listener(state, null)
        return Disposable { stateListeners -= listener }
    }

    fun request(method: String, params: JsonObject): CompletableFuture<JsonElement> {
        if (!start()) {
            return CompletableFuture.failedFuture(IllegalStateException("HitchQuill agent is not running"))
        }
        val id = requestIds.incrementAndGet()
        val future = CompletableFuture<JsonElement>()
        pending[id] = future
        runCatching { write(HitchQuillProtocol.request(id, method, params).toString()) }
            .onFailure {
                pending.remove(id)
                future.completeExceptionally(it)
            }
        return future
    }

    fun prompt(sessionId: String, prompt: String, context: List<PromptContext>): CompletableFuture<JsonElement> {
        val settings = HitchQuillSettings.getInstance().state
        val clientMessageId = UUID.randomUUID().toString()
        return request("session/prompt", JsonObject().apply {
            addProperty("sessionId", sessionId)
            addProperty("clientMessageId", clientMessageId)
            addProperty("prompt", prompt)
            addProperty("model", settings.model)
            add("contextLimits", JsonObject().apply {
                addProperty("strategy", settings.contextStrategy)
                addProperty("maxInputTokens", settings.maxInputTokens)
                addProperty("reservedOutputTokens", settings.reservedOutputTokens)
                addProperty("compactionThresholdPercent", settings.compactionThresholdPercent)
                addProperty("targetPostCompactionTokens", settings.targetPostCompactionTokens)
                addProperty("minRecentTurns", settings.minRecentTurns)
                addProperty("totalAttachmentTokens", settings.totalAttachmentTokens)
                addProperty("perAttachmentTokens", settings.perAttachmentTokens)
                addProperty("allowProviderSummaries", settings.allowProviderSummaries)
            })
            add("context", com.google.gson.JsonArray().apply {
                context.forEach { item ->
                    add(JsonObject().apply {
                        addProperty("path", item.path)
                        addProperty("content", item.content)
                        addProperty("reason", item.reason)
                        item.id?.let { addProperty("id", it) }
                    })
                }
            })
            add("contextMetadata", JsonObject().apply {
                addProperty("client", "rider")
                addProperty("resolved", true)
                addProperty("attachmentCount", context.size)
            })
        })
    }

    fun searchContext(input: ContextSearchInput): CompletableFuture<ContextResult> =
        request("context/search", ContextProtocol.searchParams(input))
            .thenApply(ContextProtocol::parseResult)

    fun resolveContext(
        input: ContextSearchInput,
        ids: List<String>,
        tokenBudget: Int = HitchQuillSettings.getInstance().state.totalAttachmentTokens,
        perItemTokenBudget: Int = HitchQuillSettings.getInstance().state.perAttachmentTokens,
    ): CompletableFuture<ContextResult> =
        request(
            "context/resolve",
            ContextProtocol.resolveParams(input, ids, tokenBudget, perItemTokenBudget),
        ).thenApply(ContextProtocol::parseResult)

    fun cancel(sessionId: String): CompletableFuture<JsonElement> =
        request("session/cancel", JsonObject().apply { addProperty("sessionId", sessionId) })

    fun listSteeringQueue(sessionId: String): CompletableFuture<List<SteeringMessage>> =
        request("session/steering/list", JsonObject().apply {
            addProperty("sessionId", sessionId)
        }).thenApply(HitchQuillProtocol::parseSteeringQueue)

    fun removeSteeringMessage(sessionId: String, messageId: String): CompletableFuture<JsonElement> =
        request("session/steering/remove", JsonObject().apply {
            addProperty("sessionId", sessionId)
            addProperty("messageId", messageId)
        })

    fun updateSteeringMessage(
        sessionId: String,
        messageId: String,
        prompt: String,
    ): CompletableFuture<JsonElement> =
        request("session/steering/update", JsonObject().apply {
            addProperty("sessionId", sessionId)
            addProperty("messageId", messageId)
            addProperty("prompt", prompt)
        })

    fun reorderSteeringMessage(
        sessionId: String,
        messageId: String,
        position: Int,
    ): CompletableFuture<JsonElement> =
        request("session/steering/reorder", JsonObject().apply {
            addProperty("sessionId", sessionId)
            addProperty("messageId", messageId)
            addProperty("position", position)
        })

    fun listSessions(): CompletableFuture<List<HitchQuillSession>> =
        request("session/list", JsonObject()).thenApply(HitchQuillProtocol::parseSessions)

    fun getSession(sessionId: String): CompletableFuture<HitchQuillSession?> =
        request("session/get", JsonObject().apply {
            addProperty("sessionId", sessionId)
        }).thenApply(HitchQuillProtocol::parseSession)

    fun listModels(): CompletableFuture<List<ProviderModel>> =
        request("provider/models", JsonObject().apply {
            add("profile", providerProfile())
        }).thenApply(HitchQuillProtocol::parseModels)

    fun completeInline(
        path: String,
        language: String,
        prefix: String,
        suffix: String,
    ): InlineCompletionRequest {
        val requestId = UUID.randomUUID().toString()
        val settings = HitchQuillSettings.getInstance().state
        val result = request("completion/complete", JsonObject().apply {
            addProperty("requestId", requestId)
            addProperty("path", path)
            addProperty("language", language)
            addProperty("prefix", prefix)
            addProperty("suffix", suffix)
            settings.completionModel.takeIf { it.isNotBlank() }?.let {
                addProperty("model", it)
            }
            addProperty("maxTokens", settings.completionMaxTokens)
            addProperty("multiline", settings.completionMultiline)
        }).thenApply {
            it.asJsonObject.get("text")?.asString.orEmpty()
        }
        return InlineCompletionRequest(requestId, result)
    }

    fun cancelInline(requestId: String): CompletableFuture<JsonElement> =
        request("completion/cancel", JsonObject().apply {
            addProperty("requestId", requestId)
        })

    fun restoreCheckpoint(checkpointId: String): CompletableFuture<List<String>> =
        request("checkpoint/restore", JsonObject().apply {
            addProperty("checkpointId", checkpointId)
        }).thenApply { result ->
            result.asJsonObject.getAsJsonArray("paths")
                ?.mapNotNull { it.takeIf(JsonElement::isJsonPrimitive)?.asString }
                .orEmpty()
        }

    fun testProvider(): CompletableFuture<String> =
        request("provider/test", JsonObject().apply {
            add("profile", providerProfile())
        }).thenApply { result ->
            val value = result.asJsonObject
            val message = value.get("message")?.asString ?: "Provider test completed"
            val latency = value.get("latencyMs")?.asLong
            val capabilities = value.getAsJsonObject("capabilities")?.let {
                "chat ${it.get("chat")?.asBoolean == true}, " +
                    "streaming ${it.get("streaming")?.asBoolean == true}, " +
                    "tools ${it.get("tools")?.asBoolean == true}"
            }
            val diagnostics = value.getAsJsonArray("diagnostics")
                ?.mapNotNull { it.takeUnless(JsonElement::isJsonNull)?.asString }
                .orEmpty()
            val summary = listOfNotNull(
                message,
                latency?.let { "$it ms" },
                value.get("modelsDiscovered")?.asInt?.let { "$it model(s)" },
                value.get("selectedModel")?.asString?.let { "probed $it" },
                capabilities,
                diagnostics.takeIf(List<String>::isNotEmpty)?.joinToString("; "),
            ).joinToString(" · ")
            if (value.get("ok")?.asBoolean == false) error(summary)
            summary
        }

    fun planAffectedVerification(base: String = "HEAD"): CompletableFuture<JsonElement> =
        request("verification/plan", JsonObject().apply { addProperty("base", base) })

    fun listAgentTerminals(): CompletableFuture<JsonElement> =
        request("terminal/list", JsonObject().apply {
            addProperty("owner", "agent")
            addProperty("includeExited", true)
        })

    fun respondToApproval(requestId: String, approved: Boolean): CompletableFuture<JsonElement> {
        val (sessionId, runId) = pendingApprovals.remove(requestId)
            ?: return CompletableFuture.failedFuture(IllegalStateException("Approval is no longer pending"))
        return request("approval/decide", JsonObject().apply {
            addProperty("sessionId", sessionId)
            addProperty("runId", runId)
            addProperty("requestId", requestId)
            addProperty("decision", if (approved) "approve" else "deny")
        })
    }

    fun respondToEdit(editId: String, applied: Boolean): CompletableFuture<JsonElement> =
        request("edit/respond", JsonObject().apply {
            addProperty("editId", editId)
            addProperty("applied", applied)
        })

    @Synchronized
    fun restart() {
        stop()
        start()
    }

    private fun initialize() {
        request("initialize", JsonObject().apply {
            addProperty("protocolVersion", HitchQuillProtocol.VERSION)
            add("clientInfo", JsonObject().apply {
                addProperty("name", "hitchquill-rider")
                addProperty("version", "0.1.0")
            })
            add("capabilities", JsonObject().apply {
                addProperty("repositoryContext", true)
                addProperty("editPreview", true)
                addProperty("approvalUi", true)
                addProperty("sessions", true)
                addProperty("providerDiscovery", true)
                addProperty("checkpoints", true)
                addProperty("taskHierarchy", true)
                addProperty("contextSearch", true)
                addProperty("contextResolve", true)
                addProperty("contextAttachments", true)
            })
        }).whenComplete { result, error ->
            if (error != null) {
                publishState(State.ERROR, error.message)
            } else {
                val version = result?.asJsonObject?.get("protocolVersion")?.asString
                if (version != HitchQuillProtocol.VERSION) {
                    publishState(State.ERROR, "Unsupported protocol version: $version")
                } else {
                    publishState(State.READY, "Connected to HitchQuill agent")
                }
            }
        }
    }

    private fun bundledAgentCommand(): List<String> {
        bundledCommand?.let { return it }
        val directory = Files.createTempDirectory("hitchquill-agent-")
        directory.toFile().deleteOnExit()
        val nodeName = if (System.getProperty("os.name").startsWith("Windows", ignoreCase = true)) {
            "node.exe"
        } else {
            "node"
        }
        fun extract(name: String): Path {
            val target = directory.resolve(name)
            val source = javaClass.getResourceAsStream("/daemon/$name")
                ?: error("Bundled HitchQuill runtime is missing: $name")
            source.use {
                Files.copy(it, target, StandardCopyOption.REPLACE_EXISTING)
            }
            target.toFile().deleteOnExit()
            return target
        }
        val node = extract(nodeName)
        val agent = extract("hitchquill-agent.mjs")
        node.toFile().setExecutable(true, true)
        agent.toFile().setExecutable(true, true)
        return listOf(node.toString(), agent.toString()).also { bundledCommand = it }
    }

    internal fun providerProfile(): JsonObject {
        val settings = HitchQuillSettings.getInstance()
        val state = settings.state
        return JsonObject().apply {
            addProperty("kind", state.providerKind)
            addProperty("id", "rider")
            addProperty("defaultModel", state.model)
            state.manualContextWindow.takeIf { it > 0 }?.let {
                addProperty("manualContextWindow", it)
            }
            state.manualOutputLimit.takeIf { it > 0 }?.let {
                addProperty("manualOutputLimit", it)
            }
            if (state.providerKind == "databricks") {
                addProperty("workspaceUrl", state.databricksHost)
                addProperty("apiMode", state.databricksApiSurface)
                add("auth", JsonObject().apply {
                    if (state.databricksAuthType == "oauth-m2m") {
                        addProperty("type", "databricks-oauth-m2m")
                        addProperty("clientId", settings.databricksClientId.orEmpty())
                        addProperty("clientSecret", settings.databricksClientSecret.orEmpty())
                        addProperty("scope", "all-apis")
                    } else {
                        addProperty("type", "databricks-pat")
                        addProperty("token", settings.apiKey.orEmpty())
                    }
                })
            } else if (state.providerKind == "local") {
                addProperty("server", state.localServer)
                addProperty("baseUrl", state.baseUrl)
                addProperty("allowExternal", state.allowExternalLocalEndpoint)
                add("auth", JsonObject().apply {
                    val key = settings.apiKey
                    if (key.isNullOrBlank()) {
                        addProperty("type", "none")
                    } else {
                        addProperty("type", "api-key")
                        addProperty("apiKey", key)
                        addProperty("header", "Authorization")
                        addProperty("scheme", "Bearer")
                    }
                })
            } else {
                addProperty("baseUrl", state.baseUrl)
                add("auth", JsonObject().apply {
                    val key = settings.apiKey
                    if (key.isNullOrBlank()) {
                        addProperty("type", "none")
                    } else {
                        addProperty("type", "api-key")
                        addProperty("apiKey", key)
                        addProperty("header", "Authorization")
                        addProperty("scheme", "Bearer")
                    }
                })
            }
        }
    }

    private fun pumpStdout(reader: BufferedReader) {
        thread(name = "hitchquill-agent-stdout", isDaemon = true) {
            reader.useLines { lines ->
                lines.forEach { line ->
                    runCatching { handleMessage(JsonParser.parseString(line).asJsonObject) }
                        .onFailure {
                            log.warn("Invalid HitchQuill protocol message: $line", it)
                            publishState(State.ERROR, "Agent sent an invalid protocol message")
                        }
                }
            }
        }
    }

    private fun pumpStderr(reader: BufferedReader) {
        thread(name = "hitchquill-agent-stderr", isDaemon = true) {
            reader.useLines { lines -> lines.forEach { log.warn("HitchQuill agent: $it") } }
        }
    }

    private fun watchExit(started: Process) {
        thread(name = "hitchquill-agent-exit", isDaemon = true) {
            val code = started.waitFor()
            synchronized(this) {
                if (process === started) {
                    process = null
                    writer = null
                    pending.values.forEach {
                        it.completeExceptionally(IllegalStateException("HitchQuill agent exited with code $code"))
                    }
                    pending.clear()
                    publishState(
                        if (code == 0) State.STOPPED else State.ERROR,
                        if (code == 0) "Agent stopped" else "Agent exited with code $code",
                    )
                }
            }
        }
    }

    private fun handleMessage(message: JsonObject) {
        val id = message.get("id")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asLong
        if (id != null) {
            val future = pending.remove(id) ?: return
            val error = message.getAsJsonObject("error")
            if (error != null) {
                future.completeExceptionally(
                    IllegalStateException(error.get("message")?.asString ?: "Agent request failed"),
                )
            } else {
                future.complete(message.get("result"))
            }
            return
        }
        if (message.get("method")?.asString == "session/update") {
            HitchQuillProtocol.parseUpdate(message.getAsJsonObject("params"))?.let { update ->
                val approval = update.event as? HitchQuillEvent.Approval
                val runId = update.runId
                if (approval != null && runId != null) {
                    pendingApprovals[approval.requestId] = update.sessionId to runId
                }
                updateListeners.forEach { it(update) }
            }
        }
    }

    @Synchronized
    private fun write(line: String) {
        val output = writer ?: error("HitchQuill agent is not running")
        output.write(line)
        output.newLine()
        output.flush()
    }

    private fun publishState(newState: State, detail: String?) {
        state = newState
        stateListeners.forEach { it(newState, detail) }
    }

    @Synchronized
    private fun stop() {
        runCatching {
            if (process?.isAlive == true) {
                val id = requestIds.incrementAndGet()
                write(HitchQuillProtocol.request(id, "shutdown", JsonObject()).toString())
            }
            writer?.close()
            process?.destroy()
        }.onFailure { log.warn("Failed to stop HitchQuill agent", it) }
        process = null
        writer = null
        pendingApprovals.clear()
        publishState(State.STOPPED, "Agent stopped")
    }

    override fun dispose() {
        stop()
    }
}

data class PromptContext(
    val path: String,
    val content: String,
    val reason: String,
    val id: String? = null,
)
