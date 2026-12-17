package dev.hitchquill.rider

import com.intellij.openapi.options.Configurable
import com.intellij.openapi.options.ConfigurationException
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBPasswordField
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JComboBox
import javax.swing.JComponent
import javax.swing.JButton
import javax.swing.JSpinner
import javax.swing.SpinnerNumberModel

class HitchQuillConfigurable : Configurable {
    private val daemonCommand = JBTextField()
    private val providerKind = JComboBox(arrayOf("local", "openai-compatible", "databricks"))
    private val localServer = JComboBox(arrayOf("ollama", "lm-studio", "vllm", "llama-cpp", "openai-compatible"))
    private val providerUrl = JBTextField()
    private val allowExternal = JBCheckBox(
        "Allow non-loopback local endpoint (may expose code, prompts, and model traffic)",
    )
    private val databricksHost = JBTextField()
    private val databricksApiSurface = JComboBox(arrayOf("serving-endpoints", "unity-ai-gateway"))
    private val databricksAuthType = JComboBox(arrayOf("pat", "oauth-m2m"))
    private val databricksClientId = JBPasswordField()
    private val databricksClientSecret = JBPasswordField()
    private val model = JBTextField()
    private val manualContextWindow = JSpinner(SpinnerNumberModel(0, 0, 2_000_000, 1_024))
    private val manualOutputLimit = JSpinner(SpinnerNumberModel(0, 0, 1_000_000, 1_024))
    private val contextStrategy = JComboBox(arrayOf("auto", "manual", "off"))
    private val maxInputTokens = JSpinner(SpinnerNumberModel(24_000, 1, 2_000_000, 1_024))
    private val reservedOutputTokens = JSpinner(SpinnerNumberModel(8_192, 1, 1_000_000, 1_024))
    private val compactionThreshold = JSpinner(SpinnerNumberModel(80, 10, 100, 5))
    private val targetPostCompaction = JSpinner(SpinnerNumberModel(16_000, 1, 2_000_000, 1_024))
    private val minRecentTurns = JSpinner(SpinnerNumberModel(4, 0, 100, 1))
    private val totalAttachmentTokens = JSpinner(SpinnerNumberModel(8_000, 0, 1_000_000, 1_000))
    private val perAttachmentTokens = JSpinner(SpinnerNumberModel(4_000, 1, 1_000_000, 1_000))
    private val allowProviderSummaries = JBCheckBox("Allow policy-controlled provider summaries")
    private val apiKey = JBPasswordField()
    private val completionEnabled = JBCheckBox("Enable automatic inline completions")
    private val completionModel = JBTextField()
    private val completionDebounce = JSpinner(SpinnerNumberModel(350, 0, 5_000, 50))
    private val completionMaxTokens = JSpinner(SpinnerNumberModel(128, 16, 2_048, 16))
    private val approvalMode = JComboBox(arrayOf("ask", "allow-read", "allow-all"))
    private val harnessCatalogUrl = JBTextField()
    private val harnessCredentialRef = JBTextField()
    private val harnessCredential = JBPasswordField()
    private val selectedHarnessId = JBTextField()
    private val updateChannel = JComboBox(arrayOf("stable", "beta", "nightly"))
    private val pluginRepositoryUrl = JBTextField()
    private val openPluginSettings = JButton("Copy repository URL and open Plugins…").apply {
        addActionListener {
            val url = pluginRepositoryUrl.text.trim()
            if (url.isNotBlank()) {
                java.awt.Toolkit.getDefaultToolkit().systemClipboard.setContents(
                    java.awt.datatransfer.StringSelection(url),
                    null,
                )
            }
            ShowSettingsUtil.getInstance().showSettingsDialog(null, "Plugins")
        }
    }
    private var panel: JComponent? = null

    init {
        localServer.addActionListener {
            providerUrl.text = localEndpoint(localServer.selectedItem as String)
        }
    }

    override fun getDisplayName(): String = "HitchQuill"

    override fun createComponent(): JComponent {
        reset()
        return FormBuilder.createFormBuilder()
            .addLabeledComponent("Daemon command:", daemonCommand)
            .addLabeledComponent("Provider:", providerKind)
            .addLabeledComponent("Local server profile:", localServer)
            .addLabeledComponent("OpenAI-compatible API URL:", providerUrl)
            .addComponent(allowExternal)
            .addLabeledComponent("Databricks workspace URL:", databricksHost)
            .addLabeledComponent("Databricks API surface:", databricksApiSurface)
            .addLabeledComponent("Databricks authentication:", databricksAuthType)
            .addLabeledComponent("Databricks OAuth client ID:", databricksClientId)
            .addLabeledComponent("Databricks OAuth client secret:", databricksClientSecret)
            .addLabeledComponent("Chat model:", model)
            .addLabeledComponent("Manual model context window (0 = auto):", manualContextWindow)
            .addLabeledComponent("Manual model output limit (0 = auto):", manualOutputLimit)
            .addLabeledComponent("API key / Databricks PAT:", apiKey)
            .addSeparator()
            .addLabeledComponent("Context compaction:", contextStrategy)
            .addLabeledComponent("Input budget:", maxInputTokens)
            .addLabeledComponent("Output reserve:", reservedOutputTokens)
            .addLabeledComponent("Compaction threshold (%):", compactionThreshold)
            .addLabeledComponent("Post-compaction target:", targetPostCompaction)
            .addLabeledComponent("Retained recent turns:", minRecentTurns)
            .addLabeledComponent("Total attachment budget:", totalAttachmentTokens)
            .addLabeledComponent("Per-attachment budget:", perAttachmentTokens)
            .addComponent(allowProviderSummaries)
            .addSeparator()
            .addComponent(completionEnabled)
            .addLabeledComponent("Completion model:", completionModel)
            .addLabeledComponent("Completion debounce (ms):", completionDebounce)
            .addLabeledComponent("Completion max tokens:", completionMaxTokens)
            .addSeparator()
            .addLabeledComponent("Tool approval:", approvalMode)
            .addSeparator()
            .addLabeledComponent("Team harness catalog URL (optional):", harnessCatalogUrl)
            .addLabeledComponent("Harness credential reference:", harnessCredentialRef)
            .addLabeledComponent("Harness credential (Password Safe):", harnessCredential)
            .addLabeledComponent("Default harness ID:", selectedHarnessId)
            .addSeparator()
            .addLabeledComponent("Update channel:", updateChannel)
            .addLabeledComponent("Custom plugin repository URL:", pluginRepositoryUrl)
            .addComponent(openPluginSettings)
            .addComponentFillVertically(javax.swing.JPanel(), 0)
            .panel
            .also { panel = it }
    }

    override fun isModified(): Boolean {
        val settings = HitchQuillSettings.getInstance()
        val state = settings.state
        return daemonCommand.text.trim() != state.daemonCommand ||
            providerKind.selectedItem != state.providerKind ||
            localServer.selectedItem != state.localServer ||
            providerUrl.text.trim() != state.baseUrl ||
            allowExternal.isSelected != state.allowExternalLocalEndpoint ||
            databricksHost.text.trim() != state.databricksHost ||
            databricksApiSurface.selectedItem != state.databricksApiSurface ||
            databricksAuthType.selectedItem != state.databricksAuthType ||
            String(databricksClientId.password) != settings.databricksClientId.orEmpty() ||
            String(databricksClientSecret.password) != settings.databricksClientSecret.orEmpty() ||
            model.text.trim() != state.model ||
            manualContextWindow.value != state.manualContextWindow ||
            manualOutputLimit.value != state.manualOutputLimit ||
            contextStrategy.selectedItem != state.contextStrategy ||
            maxInputTokens.value != state.maxInputTokens ||
            reservedOutputTokens.value != state.reservedOutputTokens ||
            compactionThreshold.value != state.compactionThresholdPercent ||
            targetPostCompaction.value != state.targetPostCompactionTokens ||
            minRecentTurns.value != state.minRecentTurns ||
            totalAttachmentTokens.value != state.totalAttachmentTokens ||
            perAttachmentTokens.value != state.perAttachmentTokens ||
            allowProviderSummaries.isSelected != state.allowProviderSummaries ||
            String(apiKey.password) != settings.apiKey.orEmpty() ||
            completionEnabled.isSelected != state.completionEnabled ||
            completionModel.text.trim() != state.completionModel ||
            completionDebounce.value != state.completionDebounceMs ||
            completionMaxTokens.value != state.completionMaxTokens ||
            approvalMode.selectedItem != state.approvalMode ||
            harnessCatalogUrl.text.trim() != state.harnessCatalogUrl ||
            harnessCredentialRef.text.trim() != state.harnessCredentialRef ||
            String(harnessCredential.password) != settings.harnessCredential.orEmpty() ||
            selectedHarnessId.text.trim() != state.selectedHarnessId ||
            updateChannel.selectedItem != state.updateChannel ||
            pluginRepositoryUrl.text.trim() != state.pluginRepositoryUrl
    }

    override fun apply() {
        val settings = HitchQuillSettings.getInstance()
        val endpoint = providerUrl.text.trim().trimEnd('/')
        if (
            providerKind.selectedItem == "local" &&
            !isLoopback(endpoint) &&
            !allowExternal.isSelected
        ) {
            throw ConfigurationException(
                "The local provider endpoint is not loopback. Enable the external endpoint warning only if the server and network are trusted.",
            )
        }
        settings.state.apply {
            daemonCommand = this@HitchQuillConfigurable.daemonCommand.text.trim()
            providerKind = this@HitchQuillConfigurable.providerKind.selectedItem as String
            localServer = this@HitchQuillConfigurable.localServer.selectedItem as String
            baseUrl = endpoint
            allowExternalLocalEndpoint = this@HitchQuillConfigurable.allowExternal.isSelected
            databricksHost = this@HitchQuillConfigurable.databricksHost.text.trim().trimEnd('/')
            databricksApiSurface = this@HitchQuillConfigurable.databricksApiSurface.selectedItem as String
            databricksAuthType = this@HitchQuillConfigurable.databricksAuthType.selectedItem as String
            model = this@HitchQuillConfigurable.model.text.trim()
            manualContextWindow = this@HitchQuillConfigurable.manualContextWindow.value as Int
            manualOutputLimit = this@HitchQuillConfigurable.manualOutputLimit.value as Int
            contextStrategy = this@HitchQuillConfigurable.contextStrategy.selectedItem as String
            maxInputTokens = this@HitchQuillConfigurable.maxInputTokens.value as Int
            reservedOutputTokens = this@HitchQuillConfigurable.reservedOutputTokens.value as Int
            compactionThresholdPercent = this@HitchQuillConfigurable.compactionThreshold.value as Int
            targetPostCompactionTokens = this@HitchQuillConfigurable.targetPostCompaction.value as Int
            minRecentTurns = this@HitchQuillConfigurable.minRecentTurns.value as Int
            totalAttachmentTokens = this@HitchQuillConfigurable.totalAttachmentTokens.value as Int
            perAttachmentTokens = this@HitchQuillConfigurable.perAttachmentTokens.value as Int
            allowProviderSummaries = this@HitchQuillConfigurable.allowProviderSummaries.isSelected
            completionEnabled = this@HitchQuillConfigurable.completionEnabled.isSelected
            completionModel = this@HitchQuillConfigurable.completionModel.text.trim()
            completionDebounceMs = this@HitchQuillConfigurable.completionDebounce.value as Int
            completionMaxTokens = this@HitchQuillConfigurable.completionMaxTokens.value as Int
            approvalMode = this@HitchQuillConfigurable.approvalMode.selectedItem as String
            harnessCatalogUrl = this@HitchQuillConfigurable.harnessCatalogUrl.text.trim()
            harnessCredentialRef = this@HitchQuillConfigurable.harnessCredentialRef.text.trim()
            selectedHarnessId = this@HitchQuillConfigurable.selectedHarnessId.text.trim().ifBlank { "native" }
            updateChannel = this@HitchQuillConfigurable.updateChannel.selectedItem as String
            pluginRepositoryUrl = this@HitchQuillConfigurable.pluginRepositoryUrl.text.trim()
        }
        settings.apiKey = String(apiKey.password).takeIf { it.isNotBlank() }
        settings.databricksClientId = String(databricksClientId.password).takeIf { it.isNotBlank() }
        settings.databricksClientSecret =
            String(databricksClientSecret.password).takeIf { it.isNotBlank() }
        settings.harnessCredential =
            String(harnessCredential.password).takeIf { it.isNotBlank() }
    }

    override fun reset() {
        val settings = HitchQuillSettings.getInstance()
        val state = settings.state
        daemonCommand.text = state.daemonCommand
        providerKind.selectedItem = state.providerKind
        localServer.selectedItem = state.localServer
        providerUrl.text = state.baseUrl
        allowExternal.isSelected = state.allowExternalLocalEndpoint
        databricksHost.text = state.databricksHost
        databricksApiSurface.selectedItem = state.databricksApiSurface
        databricksAuthType.selectedItem = state.databricksAuthType
        databricksClientId.text = settings.databricksClientId.orEmpty()
        databricksClientSecret.text = settings.databricksClientSecret.orEmpty()
        model.text = state.model
        manualContextWindow.value = state.manualContextWindow
        manualOutputLimit.value = state.manualOutputLimit
        contextStrategy.selectedItem = state.contextStrategy
        maxInputTokens.value = state.maxInputTokens
        reservedOutputTokens.value = state.reservedOutputTokens
        compactionThreshold.value = state.compactionThresholdPercent
        targetPostCompaction.value = state.targetPostCompactionTokens
        minRecentTurns.value = state.minRecentTurns
        totalAttachmentTokens.value = state.totalAttachmentTokens
        perAttachmentTokens.value = state.perAttachmentTokens
        allowProviderSummaries.isSelected = state.allowProviderSummaries
        apiKey.text = settings.apiKey.orEmpty()
        completionEnabled.isSelected = state.completionEnabled
        completionModel.text = state.completionModel
        completionDebounce.value = state.completionDebounceMs
        completionMaxTokens.value = state.completionMaxTokens
        approvalMode.selectedItem = state.approvalMode
        harnessCatalogUrl.text = state.harnessCatalogUrl
        harnessCredentialRef.text = state.harnessCredentialRef
        harnessCredential.text = settings.harnessCredential.orEmpty()
        selectedHarnessId.text = state.selectedHarnessId
        updateChannel.selectedItem = state.updateChannel
        pluginRepositoryUrl.text = state.pluginRepositoryUrl
    }

    override fun disposeUIResources() {
        panel = null
        apiKey.text = ""
        databricksClientId.text = ""
        databricksClientSecret.text = ""
        harnessCredential.text = ""
    }

    private fun localEndpoint(server: String): String = when (server) {
        "ollama" -> "http://127.0.0.1:11434/v1"
        "lm-studio" -> "http://127.0.0.1:1234/v1"
        "llama-cpp" -> "http://127.0.0.1:8080/v1"
        else -> "http://127.0.0.1:8000/v1"
    }

    private fun isLoopback(value: String): Boolean = runCatching {
        val host = java.net.URI(value).host?.lowercase()
        host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
    }.getOrDefault(false)
}
