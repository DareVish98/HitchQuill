package dev.hitchquill.rider

import java.net.URI

internal object HostedControlPlane {
    fun usageUri(configuredEndpoint: String?): URI? {
        val value = configuredEndpoint?.trim()?.takeIf(String::isNotEmpty) ?: return null
        val endpoint = runCatching { URI(value) }.getOrNull() ?: return null
        if (
            !endpoint.isAbsolute ||
            endpoint.scheme != "https" ||
            endpoint.host.isNullOrBlank() ||
            endpoint.userInfo != null ||
            endpoint.rawQuery != null ||
            endpoint.rawFragment != null
        ) return null

        val basePath = endpoint.path.trimEnd('/')
        return URI(
            endpoint.scheme,
            null,
            endpoint.host,
            endpoint.port,
            "$basePath/usage",
            null,
            null,
        )
    }
}
