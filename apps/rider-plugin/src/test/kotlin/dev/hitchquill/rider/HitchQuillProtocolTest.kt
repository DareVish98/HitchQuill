package dev.hitchquill.rider

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class HitchQuillProtocolTest {
    @Test
    fun `correlatable request has json rpc envelope`() {
        val request = HitchQuillProtocol.request(
            42,
            "session/cancel",
            JsonObject().apply { addProperty("sessionId", "rider-1") },
        )

        assertEquals("2.0", request["jsonrpc"].asString)
        assertEquals(42, request["id"].asInt)
        assertEquals("session/cancel", request["method"].asString)
        assertEquals("rider-1", request["params"].asJsonObject["sessionId"].asString)
    }

    @Test
    fun `text update is parsed structurally`() {
        val params = JsonParser.parseString(
            """{"sessionId":"rider-1","event":{"type":"text","text":"hello"}}""",
        ).asJsonObject

        val update = HitchQuillProtocol.parseUpdate(params)!!

        assertEquals("rider-1", update.sessionId)
        assertEquals("hello", assertIs<HitchQuillEvent.Text>(update.event).text)
    }

    @Test
    fun `cancelled error preserves cancellation state`() {
        val params = JsonParser.parseString(
            """{"sessionId":"rider-1","event":{"type":"error","message":"aborted","cancelled":true}}""",
        ).asJsonObject

        val failure = assertIs<HitchQuillEvent.Failure>(HitchQuillProtocol.parseUpdate(params)!!.event)

        assertEquals("aborted", failure.message)
        assertEquals(true, failure.cancelled)
    }

    @Test
    fun `session history preserves messages and recovery status`() {
        val session = HitchQuillProtocol.parseSession(JsonParser.parseString(
            """{"id":"rider-1","createdAt":"2026-01-01","updatedAt":"2026-01-02","messages":[{"id":"m1","role":"user","content":"fix it","createdAt":"2026-01-01"}],"runs":[{"status":"interrupted"}]}""",
        ))!!

        assertEquals("fix it", session.messages.single().content)
        assertTrue(session.interrupted)
    }

    @Test
    fun `steering queue and lifecycle are parsed for rider`() {
        val session = HitchQuillProtocol.parseSession(JsonParser.parseString(
            """{"id":"rider-1","messages":[],"runs":[],"steeringQueue":[{"id":"m2","prompt":"follow up","position":0}]}""",
        ))!!
        val update = HitchQuillProtocol.parseUpdate(JsonParser.parseString(
            """{"sessionId":"rider-1","runId":"r2","event":{"type":"message_queued","messageId":"m2","position":1,"prompt":"follow up"}}""",
        ).asJsonObject)!!

        assertEquals("follow up", session.steeringQueue.single().prompt)
        val steering = assertIs<HitchQuillEvent.Steering>(update.event)
        assertEquals("message_queued", steering.status)
        assertEquals(1, steering.position)
    }

    @Test
    fun `canonical task and checkpoint events are structured`() {
        val taskParams = JsonParser.parseString(
            """{"sessionId":"rider-1","sequence":2,"event":{"type":"task","event":{"type":"progress","taskId":"t1","message":"reading"}}}""",
        ).asJsonObject
        val checkpointParams = JsonParser.parseString(
            """{"sessionId":"rider-1","event":{"type":"checkpoint","checkpoint":{"id":"cp1","createdAt":"now","paths":["a.cs"]}}}""",
        ).asJsonObject

        val task = HitchQuillProtocol.parseUpdate(taskParams)!!
        val checkpoint = assertIs<HitchQuillEvent.Checkpoint>(
            HitchQuillProtocol.parseUpdate(checkpointParams)!!.event,
        )

        assertEquals(2, task.sequence)
        assertEquals("reading", assertIs<HitchQuillEvent.Task>(task.event).detail)
        assertEquals(listOf("a.cs"), checkpoint.paths)
    }

    @Test
    fun `provider model discovery result is decoded`() {
        val models = HitchQuillProtocol.parseModels(JsonParser.parseString(
            """{"models":[{"id":"endpoint-a","displayName":"Endpoint A","source":"databricks-endpoint","state":"READY"}]}""",
        ))

        assertEquals("endpoint-a", models.single().id)
        assertEquals("databricks-endpoint", models.single().source)
    }

    @Test
    fun `canonical context payload includes rider signals and budgets`() {
        val input = ContextSearchInput(
            query = "account service",
            includeGitState = true,
            diagnostics = listOf(ClientDiagnostic("src/A.cs", "Cannot resolve X", "error")),
            recentEdits = listOf(ClientRecentEdit("src/B.cs", "class B {}", editedAt = "2026-01-02T00:00:00Z")),
        )

        val params = ContextProtocol.resolveParams(input, listOf("ctx-1"), 1_000, 250)

        assertEquals("account service", params["query"].asString)
        assertTrue(params["includeGitState"].asBoolean)
        assertEquals("error", params["diagnostics"].asJsonArray[0].asJsonObject["severity"].asString)
        assertEquals("ctx-1", params["ids"].asJsonArray.single().asString)
        assertEquals(1_000, params["tokenBudget"].asInt)
        assertEquals(250, params["perItemTokenBudget"].asInt)
    }

    @Test
    fun `canonical context result preserves provenance and truncation`() {
        val result = ContextProtocol.parseResult(JsonParser.parseString(
            """{"items":[{"id":"ctx-1","kind":"symbol","label":"A — src/A.cs","content":"class A {}","provenance":{"path":"src/A.cs","source":"workspace","reason":"symbol:A","freshness":"2026-01-02T00:00:00Z","contentHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"sensitivity":"normal","estimatedTokens":3,"score":5,"truncated":true,"originalEstimatedTokens":20}],"omitted":[{"id":"ctx-2","reason":"global-budget","estimatedTokens":10}],"estimatedTokens":3,"tokenBudget":100}""",
        ))

        val item = result.items.single()
        assertEquals("workspace", item.provenance.source)
        assertTrue(item.truncated)
        assertEquals(20, item.originalEstimatedTokens)
        assertEquals("global-budget", result.omitted.single().reason)
    }

    @Test
    fun `secret local attachments are never converted to prompt context`() {
        val secret = ContextProtocol.localAttachment(
            "terminal",
            "Terminal",
            "hitchquill://terminal",
            "api_key=abcdefghijklmnopqrstuvwxyz",
            "user-provided-terminal",
        )

        assertEquals("secret", secret.sensitivity)
        assertNull(ContextProtocol.safePromptContext(secret))
    }
}
