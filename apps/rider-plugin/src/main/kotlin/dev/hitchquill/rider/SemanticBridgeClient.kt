package dev.hitchquill.rider

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicLong

fun interface RdJsonCallTransport {
    fun call(endpoint: String, requestJson: String): CompletableFuture<String>
}

data class SemanticCapabilities(
    val symbols: Boolean,
    val usages: Boolean,
    val inspections: Boolean,
    val debugger: Boolean,
    val refactorSafeEdits: Boolean,
    val runConfigurations: Boolean,
)

data class SemanticLocation(val file: String, val line: Int, val column: Int)
data class SemanticSymbol(
    val name: String,
    val kind: String,
    val documentation: String?,
    val declaration: SemanticLocation,
    val usages: List<SemanticLocation>,
)

/**
 * Typed frontend for the versioned raw-JSON RD call exposed by the ReSharper
 * backend. Product-specific startup code only supplies the generated RD call
 * transport; protocol validation and capability fallback stay here.
 */
class SemanticBridgeClient(private val transport: RdJsonCallTransport) {
    private val sequence = AtomicLong()

    fun initialize(): CompletableFuture<SemanticCapabilities> =
        call("bridge/initialize", JsonObject()).thenApply { result ->
            val capabilities = result.asJsonObject
            SemanticCapabilities(
                capabilities.boolean("symbols"),
                capabilities.boolean("usages"),
                capabilities.boolean("inspections"),
                capabilities.boolean("debugger"),
                capabilities.boolean("refactorSafeEdits"),
                capabilities.boolean("runConfigurations"),
            )
        }

    fun resolveSymbol(location: SemanticLocation): CompletableFuture<SemanticSymbol?> =
        call("bridge/symbol", JsonObject().apply {
            addProperty("file", location.file)
            addProperty("line", location.line)
            addProperty("column", location.column)
        }).thenApply { result ->
            result.takeUnless(JsonElement::isJsonNull)?.asJsonObject?.let { symbol ->
                SemanticSymbol(
                    symbol.string("name"),
                    symbol.string("kind"),
                    symbol.get("documentation")?.takeUnless(JsonElement::isJsonNull)?.asString,
                    symbol.getAsJsonObject("declaration").location(),
                    symbol.getAsJsonArray("usages")?.map { it.asJsonObject.location() }.orEmpty(),
                )
            }
        }

    fun inspections(file: String): CompletableFuture<JsonArray> =
        call("bridge/inspections", JsonObject().apply {
            addProperty("file", file)
        }).thenApply(JsonElement::getAsJsonArray)

    fun debugContext(): CompletableFuture<JsonObject?> =
        call("bridge/debugContext", JsonObject()).thenApply {
            it.takeUnless(JsonElement::isJsonNull)?.asJsonObject
        }

    fun applyRefactoring(
        refactoringId: String,
        arguments: Map<String, String>,
    ): CompletableFuture<String> =
        call("bridge/applyRefactoring", JsonObject().apply {
            addProperty("refactoringId", refactoringId)
            add("arguments", JsonObject().apply {
                arguments.forEach(::addProperty)
            })
        }).thenApply(JsonElement::getAsString)

    private fun call(method: String, params: JsonObject): CompletableFuture<JsonElement> {
        val id = sequence.incrementAndGet()
        val request = JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            addProperty("id", id)
            addProperty("method", method)
            add("params", params)
        }
        return transport.call(ENDPOINT, request.toString()).thenApply { json ->
            val response = JsonParser.parseString(json).asJsonObject
            response.getAsJsonObject("error")?.let { error ->
                throw IllegalStateException(
                    "Semantic bridge ${error.get("code")?.asInt}: ${error.get("message")?.asString}",
                )
            }
            response.get("result") ?: throw IllegalStateException("Semantic bridge returned no result")
        }
    }

    private fun JsonObject.boolean(name: String): Boolean = get(name)?.asBoolean ?: false
    private fun JsonObject.string(name: String): String = get(name)?.asString.orEmpty()
    private fun JsonObject.location() = SemanticLocation(
        string("file"),
        get("line")?.asInt ?: 0,
        get("column")?.asInt ?: 0,
    )

    companion object {
        const val ENDPOINT = "hitchquill.semanticBridge.v0_1"
    }
}
