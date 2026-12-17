package dev.hitchquill.rider

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import java.security.MessageDigest
import java.time.Instant

data class ContextRange(
    val startLine: Int,
    val startColumn: Int,
    val endLine: Int,
    val endColumn: Int,
)

data class ContextProvenance(
    val path: String,
    val range: ContextRange?,
    val source: String,
    val reason: String,
    val freshness: String,
    val contentHash: String,
)

data class ContextAttachment(
    val id: String,
    val kind: String,
    val label: String,
    val content: String,
    val provenance: ContextProvenance,
    val sensitivity: String,
    val estimatedTokens: Int,
    val score: Double,
    val truncated: Boolean,
    val originalEstimatedTokens: Int?,
)

data class ContextOmission(val id: String, val reason: String, val estimatedTokens: Int)

data class ContextResult(
    val items: List<ContextAttachment>,
    val omitted: List<ContextOmission>,
    val estimatedTokens: Int,
    val tokenBudget: Int?,
)

data class ClientDiagnostic(
    val path: String,
    val message: String,
    val severity: String,
    val range: ContextRange? = null,
    val updatedAt: String? = null,
)

data class ClientRecentEdit(
    val path: String,
    val content: String? = null,
    val range: ContextRange? = null,
    val editedAt: String,
)

data class ContextSearchInput(
    val query: String,
    val limit: Int = 20,
    val exclusions: List<String> = emptyList(),
    val includeGitState: Boolean = true,
    val diagnostics: List<ClientDiagnostic> = emptyList(),
    val recentEdits: List<ClientRecentEdit> = emptyList(),
)

internal object ContextProtocol {
    fun searchParams(input: ContextSearchInput): JsonObject = commonParams(input)

    fun resolveParams(
        input: ContextSearchInput,
        ids: List<String>,
        tokenBudget: Int = 16_000,
        perItemTokenBudget: Int = 4_000,
    ): JsonObject = commonParams(input).apply {
        add("ids", JsonArray().apply { ids.forEach(::add) })
        addProperty("tokenBudget", tokenBudget)
        addProperty("perItemTokenBudget", perItemTokenBudget)
    }

    fun parseResult(value: JsonElement?): ContextResult {
        val result = value?.takeIf(JsonElement::isJsonObject)?.asJsonObject ?: JsonObject()
        val items = result.getAsJsonArray("items")?.mapNotNull { element ->
            element.takeIf(JsonElement::isJsonObject)?.asJsonObject?.let(::parseAttachment)
        }.orEmpty()
        val omitted = result.getAsJsonArray("omitted")?.mapNotNull { element ->
            val item = element.takeIf(JsonElement::isJsonObject)?.asJsonObject ?: return@mapNotNull null
            ContextOmission(
                item.string("id") ?: return@mapNotNull null,
                item.string("reason") ?: return@mapNotNull null,
                item.integer("estimatedTokens") ?: 0,
            )
        }.orEmpty()
        return ContextResult(
            items,
            omitted,
            result.integer("estimatedTokens") ?: items.sumOf(ContextAttachment::estimatedTokens),
            result.integer("tokenBudget"),
        )
    }

    fun localAttachment(
        kind: String,
        label: String,
        path: String,
        content: String,
        reason: String,
        freshness: String = Instant.now().toString(),
        range: ContextRange? = null,
        perItemTokenBudget: Int = 4_000,
    ): ContextAttachment {
        val originalTokens = estimateTokens(content)
        val truncated = originalTokens > perItemTokenBudget
        val safeContent = if (truncated) content.take(perItemTokenBudget * 4) else content
        val hash = sha256(safeContent)
        val sensitivity = when {
            SECRET_PATTERNS.any { it.containsMatchIn(content) } -> "secret"
            SENSITIVE_PATH.containsMatchIn(path) -> "sensitive"
            else -> "normal"
        }
        return ContextAttachment(
            id = sha256("$kind\u0000$path\u0000$range\u0000$hash").take(24),
            kind = kind,
            label = label,
            content = safeContent,
            provenance = ContextProvenance(path, range, "rider", reason, freshness, hash),
            sensitivity = sensitivity,
            estimatedTokens = estimateTokens(safeContent),
            score = 0.0,
            truncated = truncated,
            originalEstimatedTokens = originalTokens.takeIf { truncated },
        )
    }

    fun safePromptContext(item: ContextAttachment): PromptContext? =
        item.takeUnless { it.sensitivity == "secret" }?.let {
            PromptContext(it.provenance.path, it.content, it.provenance.reason, it.id)
        }

    private fun commonParams(input: ContextSearchInput): JsonObject = JsonObject().apply {
        addProperty("query", input.query)
        addProperty("limit", input.limit.coerceIn(1, 200))
        add("exclusions", JsonArray().apply { input.exclusions.forEach(::add) })
        addProperty("includeGitState", input.includeGitState)
        add("diagnostics", JsonArray().apply {
            input.diagnostics.forEach { diagnostic ->
                add(JsonObject().apply {
                    addProperty("path", diagnostic.path)
                    addProperty("message", diagnostic.message)
                    addProperty("severity", diagnostic.severity)
                    diagnostic.range?.let { add("range", rangeJson(it)) }
                    diagnostic.updatedAt?.let { value -> addProperty("updatedAt", value) }
                })
            }
        })
        add("recentEdits", JsonArray().apply {
            input.recentEdits.forEach { edit ->
                add(JsonObject().apply {
                    addProperty("path", edit.path)
                    edit.content?.let { value -> addProperty("content", value) }
                    edit.range?.let { add("range", rangeJson(it)) }
                    addProperty("editedAt", edit.editedAt)
                })
            }
        })
    }

    private fun parseAttachment(item: JsonObject): ContextAttachment? {
        val provenance = item.getAsJsonObject("provenance") ?: return null
        return ContextAttachment(
            id = item.string("id") ?: return null,
            kind = item.string("kind") ?: return null,
            label = item.string("label") ?: return null,
            content = item.string("content").orEmpty(),
            provenance = ContextProvenance(
                path = provenance.string("path") ?: return null,
                range = provenance.getAsJsonObject("range")?.let(::parseRange),
                source = provenance.string("source") ?: return null,
                reason = provenance.string("reason") ?: return null,
                freshness = provenance.string("freshness") ?: return null,
                contentHash = provenance.string("contentHash") ?: return null,
            ),
            sensitivity = item.string("sensitivity") ?: "normal",
            estimatedTokens = item.integer("estimatedTokens") ?: 0,
            score = item.get("score")?.asDouble ?: 0.0,
            truncated = item.get("truncated")?.asBoolean ?: false,
            originalEstimatedTokens = item.integer("originalEstimatedTokens"),
        )
    }

    private fun parseRange(value: JsonObject) = ContextRange(
        value.integer("startLine") ?: 1,
        value.integer("startColumn") ?: 0,
        value.integer("endLine") ?: 1,
        value.integer("endColumn") ?: 0,
    )

    private fun rangeJson(value: ContextRange) = JsonObject().apply {
        addProperty("startLine", value.startLine)
        addProperty("startColumn", value.startColumn)
        addProperty("endLine", value.endLine)
        addProperty("endColumn", value.endColumn)
    }

    private fun JsonObject.string(name: String): String? =
        get(name)?.takeUnless(JsonElement::isJsonNull)?.asString

    private fun JsonObject.integer(name: String): Int? =
        get(name)?.takeUnless(JsonElement::isJsonNull)?.asInt

    private fun estimateTokens(value: String) = (value.length + 3) / 4

    private fun sha256(value: String): String = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }

    private val SENSITIVE_PATH = Regex(
        """(?:^|/)(?:\.env|.*(?:secret|credential|token|key).*)(?:$|\.)""",
        RegexOption.IGNORE_CASE,
    )
    private val SECRET_PATTERNS = listOf(
        Regex("""\b(?:sk|pk)_[A-Za-z0-9_-]{16,}\b"""),
        Regex("""\b(?:ghp|github_pat)_[A-Za-z0-9_]{16,}\b"""),
        Regex("""\bAKIA[0-9A-Z]{16}\b"""),
        Regex("""\b(?:dapi|dapij)[A-Za-z0-9]{20,}\b"""),
        Regex(
            """\b(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[^\s"',;]{6,}""",
            RegexOption.IGNORE_CASE,
        ),
    )
}
