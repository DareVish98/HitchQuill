package dev.hitchquill.rider

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class HostedControlPlaneTest {
    @Test
    fun `usage entry point preserves an HTTPS deployment base path`() {
        assertEquals(
            "https://hitchquill.example.test/platform/usage",
            HostedControlPlane.usageUri(" https://hitchquill.example.test/platform/ ")?.toString(),
        )
    }

    @Test
    fun `hosted entry point rejects unsafe or ambiguous endpoints`() {
        listOf(
            null,
            "",
            "http://hitchquill.example.test",
            "https://",
            "https://user:secret@hitchquill.example.test",
            "https://hitchquill.example.test?token=secret",
            "https://hitchquill.example.test/#fragment",
        ).forEach { assertNull(HostedControlPlane.usageUri(it), it) }
    }

    @Test
    fun `hosted entry point contains no credential material`() {
        val uri = HostedControlPlane.usageUri("https://hitchquill.example.test")

        assertEquals("https://hitchquill.example.test/usage", uri?.toString())
        assertNull(uri?.userInfo)
        assertNull(uri?.query)
        assertNull(uri?.fragment)
    }
}
