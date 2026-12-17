package dev.hitchquill.rider

import java.util.concurrent.CompletableFuture
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SemanticBridgeClientTest {
    @Test
    fun `negotiates capabilities over the versioned endpoint`() {
        var endpoint = ""
        val client = SemanticBridgeClient { actualEndpoint, _ ->
            endpoint = actualEndpoint
            CompletableFuture.completedFuture(
                """{"jsonrpc":"2.0","id":1,"result":{"symbols":true,"usages":true,"inspections":false,"debugger":false,"refactorSafeEdits":false,"runConfigurations":false}}""",
            )
        }

        val capabilities = client.initialize().join()

        assertEquals(SemanticBridgeClient.ENDPOINT, endpoint)
        assertTrue(capabilities.symbols)
        assertTrue(capabilities.usages)
    }

    @Test
    fun `decodes symbol declarations and usages`() {
        val client = SemanticBridgeClient { _, _ ->
            CompletableFuture.completedFuture(
                """{"jsonrpc":"2.0","id":2,"result":{"name":"Example","kind":"class","documentation":"Docs","declaration":{"file":"a.cs","line":1,"column":2},"usages":[{"file":"b.cs","line":3,"column":4}]}}""",
            )
        }

        val symbol = client.resolveSymbol(SemanticLocation("a.cs", 1, 2)).join()

        assertEquals("Example", symbol?.name)
        assertEquals("b.cs", symbol?.usages?.single()?.file)
    }
}
