package dev.hitchquill.rider

import com.google.gson.JsonElement
import com.google.gson.JsonObject

sealed interface HitchQuillEvent {
    data class Text(val text: String) : HitchQuillEvent
    data class Tool(val tool: String, val status: String, val detail: String? = null) : HitchQuillEvent
    data class Evidence(val criterion: String, val artifact: String) : HitchQuillEvent
    data class Checkpoint(
        val id: String,
        val createdAt: String,
        val paths: List<String>,
    ) : HitchQuillEvent
    data class Task(
        val taskId: String,
        val status: String,
        val title: String?,
        val detail: String?,
        val parentTaskId: String? = null,
    ) : HitchQuillEvent
    data class Subagent(
        val taskId: String,
        val status: String,
        val title: String?,
        val parentTaskId: String?,
    ) : HitchQuillEvent
    data class ContextProvenance(
        val path: String,
        val reason: String,
        val freshness: String?,
    ) : HitchQuillEvent
    data class ContextUsage(
        val estimatedInputTokens: Int,
        val availableInputTokens: Int,
        val percent: Double,
        val strategy: String?,
    ) : HitchQuillEvent
    data class Done(val inputTokens: Int?, val outputTokens: Int?) : HitchQuillEvent
    data class Failure(val message: String, val cancelled: Boolean) : HitchQuillEvent
    data class Steering(
        val status: String,
        val messageId: String,
        val position: Int? = null,
        val prompt: String? = null,
    ) : HitchQuillEvent
    data class Approval(
        val requestId: String,
        val title: String,
        val detail: String,
        val effect: String,
        val path: String? = null,
        val proposedContent: String? = null,
    ) : HitchQuillEvent
    data class EditPreview(
        val requestId: String,
        val path: String,
        val diff: String,
    ) : HitchQuillEvent
    data class Edit(
        val editId: String,
        val path: String,
        val before: String,
        val after: String,
    ) : HitchQuillEvent
    data class Unknown(val type: String, val payload: JsonObject) : HitchQuillEvent
}

data class SessionUpdate(
    val sessionId: String,
    val runId: String?,
    val sequence: Int?,
    val event: HitchQuillEvent,
)

data class SessionMessage(val role: String, val content: String, val createdAt: String?)
data class SteeringMessage(val id: String, val prompt: String, val position: Int)
data class HitchQuillSession(
    val id: String,
    val createdAt: String?,
    val updatedAt: String?,
    val messages: List<SessionMessage>,
    val interrupted: Boolean,
    val steeringQueue: List<SteeringMessage>,
)

data class ProviderModel(
    val id: String,
    val displayName: String?,
    val source: String?,
    val state: String?,
)

internal object HitchQuillProtocol {
    const val VERSION = "0.1"

    fun request(id: Long, method: String, params: JsonElement): JsonObject = JsonObject().apply {
        addProperty("jsonrpc", "2.0")
        addProperty("id", id)
        addProperty("method", method)
        add("params", params)
    }

    fun parseUpdate(params: JsonObject): SessionUpdate? {
        val sessionId = params.string("sessionId") ?: return null
        val runId = params.string("runId")
        val payload = params.getAsJsonObject("event") ?: return null
        val type = payload.string("type") ?: "unknown"
        val event = when (type) {
            "text" -> HitchQuillEvent.Text(payload.string("text").orEmpty())
            "tool", "tool_result" -> HitchQuillEvent.Tool(
                payload.string("tool") ?: payload.string("requestId").orEmpty(),
                payload.string("status") ?: "completed",
                payload.string("result"),
            )
            "evidence" -> HitchQuillEvent.Evidence(
                payload.string("criterion").orEmpty(),
                payload.string("artifact").orEmpty(),
            )
            "done" -> {
                val usage = payload.getAsJsonObject("usage")
                HitchQuillEvent.Done(usage?.integer("inputTokens"), usage?.integer("outputTokens"))
            }
            "error" -> HitchQuillEvent.Failure(
                payload.string("message") ?: "Agent request failed",
                payload.get("cancelled")?.asBoolean == true,
            )
            "run_started", "message_queued", "message_started", "message_removed", "queue_reordered" ->
                HitchQuillEvent.Steering(
                    type,
                    payload.string("messageId").orEmpty(),
                    payload.integer("position"),
                    payload.string("prompt"),
                )
            "tool_request" -> {
                val request = payload.getAsJsonObject("request") ?: JsonObject()
                val tool = request.string("tool") ?: "tool"
                HitchQuillEvent.Tool(tool, "requested", payload.string("reason"))
            }
            "approval_request" -> HitchQuillEvent.Approval(
                payload.string("requestId").orEmpty(),
                "Allow ${payload.string("effect") ?: "action"}?",
                payload.string("reason").orEmpty(),
                payload.string("effect") ?: "unknown",
            )
            "approval" -> HitchQuillEvent.Tool(
                "Approval ${payload.string("requestId").orEmpty()}",
                payload.string("decision").orEmpty(),
            )
            "edit_preview" -> {
                val preview = payload.getAsJsonObject("preview") ?: JsonObject()
                HitchQuillEvent.EditPreview(
                    preview.string("requestId").orEmpty(),
                    preview.string("path").orEmpty(),
                    preview.string("diff").orEmpty(),
                )
            }
            "edit" -> HitchQuillEvent.Edit(
                payload.string("editId") ?: payload.string("id").orEmpty(),
                payload.string("path").orEmpty(),
                payload.string("before").orEmpty(),
                payload.string("after").orEmpty(),
            )
            "checkpoint" -> {
                val checkpoint = payload.getAsJsonObject("checkpoint") ?: JsonObject()
                HitchQuillEvent.Checkpoint(
                    checkpoint.string("id").orEmpty(),
                    checkpoint.string("createdAt").orEmpty(),
                    checkpoint.getAsJsonArray("paths")?.mapNotNull {
                        it.takeUnless(JsonElement::isJsonNull)?.asString
                    }.orEmpty(),
                )
            }
            "task" -> {
                val task = payload.getAsJsonObject("event") ?: JsonObject()
                HitchQuillEvent.Task(
                    task.string("taskId").orEmpty(),
                    task.string("type") ?: "progress",
                    task.string("title"),
                    task.string("message") ?: task.string("result") ?: task.string("error"),
                    task.string("parentTaskId"),
                )
            }
            "subagent_started", "subagent_progress", "subagent_completed", "subagent_failed" ->
                HitchQuillEvent.Subagent(
                    payload.string("taskId") ?: payload.string("id").orEmpty(),
                    type.removePrefix("subagent_"),
                    payload.string("title") ?: payload.string("name"),
                    payload.string("parentTaskId"),
                )
            "context", "context_provenance" -> HitchQuillEvent.ContextProvenance(
                payload.string("path").orEmpty(),
                payload.string("reason") ?: "agent",
                payload.string("freshness"),
            )
            "context_usage" -> {
                val usage = payload.getAsJsonObject("usage") ?: JsonObject()
                val effective = usage.getAsJsonObject("effective")
                HitchQuillEvent.ContextUsage(
                    usage.integer("estimatedInputTokens") ?: 0,
                    usage.integer("availableInputTokens") ?: 1,
                    usage.get("percent")?.asDouble ?: 0.0,
                    effective?.string("strategy"),
                )
            }
            else -> HitchQuillEvent.Unknown(type, payload)
        }
        return SessionUpdate(sessionId, runId, params.integer("sequence"), event)
    }

    fun parseSession(value: JsonElement?): HitchQuillSession? {
        val session = value?.takeUnless(JsonElement::isJsonNull)?.asJsonObject ?: return null
        val messages = session.getAsJsonArray("messages")?.mapNotNull { item ->
            val message = item.takeIf(JsonElement::isJsonObject)?.asJsonObject ?: return@mapNotNull null
            SessionMessage(
                message.string("role") ?: return@mapNotNull null,
                message.string("content").orEmpty(),
                message.string("createdAt"),
            )
        }.orEmpty()
        val interrupted = session.getAsJsonArray("runs")?.any { item ->
            item.isJsonObject && item.asJsonObject.string("status") == "interrupted"
        } == true
        val steeringQueue = parseSteeringQueue(session.get("steeringQueue"))
        return HitchQuillSession(
            session.string("id") ?: return null,
            session.string("createdAt"),
            session.string("updatedAt"),
            messages,
            interrupted,
            steeringQueue,
        )
    }

    fun parseSessions(value: JsonElement?): List<HitchQuillSession> =
        value?.takeIf(JsonElement::isJsonArray)?.asJsonArray
            ?.mapNotNull(::parseSession)
            .orEmpty()

    fun parseSteeringQueue(value: JsonElement?): List<SteeringMessage> =
        value?.takeIf(JsonElement::isJsonArray)?.asJsonArray?.mapNotNull { item ->
            val message = item.takeIf(JsonElement::isJsonObject)?.asJsonObject
                ?: return@mapNotNull null
            SteeringMessage(
                message.string("id") ?: return@mapNotNull null,
                message.string("prompt").orEmpty(),
                message.integer("position") ?: 0,
            )
        }.orEmpty()

    fun parseModels(value: JsonElement?): List<ProviderModel> {
        val models = value?.takeIf(JsonElement::isJsonObject)?.asJsonObject
            ?.getAsJsonArray("models") ?: return emptyList()
        return models.mapNotNull { item ->
            val model = item.takeIf(JsonElement::isJsonObject)?.asJsonObject ?: return@mapNotNull null
            ProviderModel(
                model.string("id") ?: return@mapNotNull null,
                model.string("displayName"),
                model.string("source"),
                model.string("state"),
            )
        }
    }

    private fun JsonObject.string(name: String): String? =
        get(name)?.takeUnless { it.isJsonNull }?.asString

    private fun JsonObject.integer(name: String): Int? =
        get(name)?.takeUnless { it.isJsonNull }?.asInt
}
