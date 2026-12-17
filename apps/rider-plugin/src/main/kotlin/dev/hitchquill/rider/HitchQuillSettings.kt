package dev.hitchquill.rider

import com.intellij.credentialStore.CredentialAttributes
import com.intellij.credentialStore.Credentials
import com.intellij.credentialStore.generateServiceName
import com.intellij.ide.passwordSafe.PasswordSafe
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage

@Service(Service.Level.APP)
@State(name = "HitchQuillSettings", storages = [Storage("hitchquill.xml")])
class HitchQuillSettings : PersistentStateComponent<HitchQuillSettings.State> {
    data class State(
        var daemonCommand: String = "",
        var providerKind: String = "local",
        var localServer: String = "ollama",
        var baseUrl: String = "http://127.0.0.1:11434/v1",
        var allowExternalLocalEndpoint: Boolean = false,
        var databricksHost: String = "",
        var databricksApiSurface: String = "serving-endpoints",
        var databricksAuthType: String = "pat",
        var model: String = "qwen2.5-coder",
        var manualContextWindow: Int = 0,
        var manualOutputLimit: Int = 0,
        var contextStrategy: String = "auto",
        var maxInputTokens: Int = 24_000,
        var reservedOutputTokens: Int = 8_192,
        var compactionThresholdPercent: Int = 80,
        var targetPostCompactionTokens: Int = 16_000,
        var minRecentTurns: Int = 4,
        var totalAttachmentTokens: Int = 8_000,
        var perAttachmentTokens: Int = 4_000,
        var allowProviderSummaries: Boolean = false,
        var completionModel: String = "",
        var completionEnabled: Boolean = true,
        var completionDebounceMs: Int = 350,
        var completionMaxTokens: Int = 128,
        var completionPrefixCharacters: Int = 16_000,
        var completionSuffixCharacters: Int = 8_000,
        var completionMultiline: Boolean = true,
        var approvalMode: String = "ask",
        var harnessCatalogUrl: String = "",
        var harnessCredentialRef: String = "password-safe:hitchquill-harness",
        var selectedHarnessId: String = "native",
        var updateChannel: String = "stable",
        var pluginRepositoryUrl: String = "",
    )

    private var settings = State()

    override fun getState(): State = settings

    override fun loadState(state: State) {
        settings = state
    }

    var apiKey: String?
        get() = password("provider-api-key")
        set(value) {
            password("provider-api-key", value)
        }

    var databricksClientId: String?
        get() = password("databricks-client-id")
        set(value) = password("databricks-client-id", value)

    var databricksClientSecret: String?
        get() = password("databricks-client-secret")
        set(value) = password("databricks-client-secret", value)

    var harnessCredential: String?
        get() = password("harness-credential")
        set(value) = password("harness-credential", value)

    private fun password(key: String): String? =
        PasswordSafe.instance.getPassword(credentials(key))

    private fun password(key: String, value: String?) {
        PasswordSafe.instance.set(
            credentials(key),
            value?.let { Credentials("hitchquill", it) },
        )
    }

    private fun credentials(key: String) = CredentialAttributes(
        generateServiceName("HitchQuill Rider", key),
    )

    companion object {
        fun getInstance(): HitchQuillSettings =
            ApplicationManager.getApplication().getService(HitchQuillSettings::class.java)
    }
}
