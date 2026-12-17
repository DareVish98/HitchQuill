package dev.hitchquill.rider

import com.intellij.ide.BrowserUtil
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptor
import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.impl.DocumentMarkupModel
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiNamedElement
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.ui.JBColor
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextArea
import com.intellij.ui.content.ContentFactory
import java.awt.BorderLayout
import java.awt.FlowLayout
import java.awt.Font
import java.awt.datatransfer.StringSelection
import java.awt.event.InputEvent
import java.awt.event.KeyEvent
import java.nio.file.Path
import java.time.Instant
import java.util.LinkedHashMap
import java.util.UUID
import java.util.concurrent.CompletableFuture
import javax.swing.AbstractAction
import javax.swing.BorderFactory
import javax.swing.BoxLayout
import javax.swing.JButton
import javax.swing.JCheckBox
import javax.swing.JComponent
import javax.swing.JComboBox
import javax.swing.JLabel
import javax.swing.JList
import javax.swing.JOptionPane
import javax.swing.JPanel
import javax.swing.KeyStroke
import javax.swing.SwingUtilities

class HitchQuillToolWindowFactory : ToolWindowFactory {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val service = project.getService(AgentProcessService::class.java)
        val chat = HitchQuillChatPanel(project, service)
        val panel = chat.component
        val content = ContentFactory.getInstance().createContent(panel, "", false)
        toolWindow.contentManager.addContent(content)
        Disposer.register(content, chat)
    }
}

private class HitchQuillChatPanel(
    private val project: Project,
    private val service: AgentProcessService,
) : com.intellij.openapi.Disposable {
    private val status = JLabel("Agent stopped")
    private val sessionLabel = JLabel()
    private val contextMeter = JLabel("Context —")
    private val contextToggle = JCheckBox("Include active editor", true)
    private val contextLabel = JLabel("No editor context")
    private val attachments = LinkedHashMap<String, ContextAttachment>()
    private val attachmentRows = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
    }
    private var remoteSearch: ContextSearchInput? = null
    private val messages = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        border = BorderFactory.createEmptyBorder(8, 8, 8, 8)
    }
    private val scroll = JBScrollPane(messages)
    private val input = JBTextArea(3, 20).apply {
        lineWrap = true
        wrapStyleWord = true
        emptyText.text = "Ask HitchQuill…  (Ctrl+Enter to send)"
    }
    private val send = JButton("Send")
    private val cancel = JButton("Interrupt now").apply { isEnabled = false }
    private val retry = JButton("Retry").apply { isEnabled = false }
    private val editPrompt = JButton("Edit last").apply { isEnabled = false }
    private val mode = JComboBox(arrayOf("Ask", "Plan", "Agent", "Debug")).apply {
        selectedItem = "Agent"
    }
    private val model = JComboBox(arrayOf(HitchQuillSettings.getInstance().state.model)).apply {
        isEditable = true
        toolTipText = "Chat model; open to discover provider models"
    }
    private var sessionId = newSessionId()
    private var activeAssistant: JBTextArea? = null
    private var activeAssistantPlaceholder = true
    private var lastPrompt: String? = null
    private var lastContext: List<PromptContext> = emptyList()
    private var busy = false

    val component: JComponent = JPanel(BorderLayout(0, 6)).apply {
        border = BorderFactory.createEmptyBorder(6, 6, 6, 6)
        add(header(), BorderLayout.NORTH)
        add(scroll, BorderLayout.CENTER)
        add(composer(), BorderLayout.SOUTH)
    }

    init {
        updateSessionLabel()
        refreshContextLabel()
        send.addActionListener { submit() }
        cancel.addActionListener { cancel() }
        retry.addActionListener { retry() }
        editPrompt.addActionListener {
            lastPrompt?.let {
                input.text = it
                input.requestFocusInWindow()
            }
        }
        model.addActionListener {
            (model.editor.item as? String)?.takeIf(String::isNotBlank)?.let {
                HitchQuillSettings.getInstance().state.model = it
            }
        }
        contextToggle.addActionListener { refreshContextLabel() }
        input.inputMap.put(
            KeyStroke.getKeyStroke(KeyEvent.VK_ENTER, InputEvent.CTRL_DOWN_MASK),
            "hitchquill.send",
        )
        input.actionMap.put("hitchquill.send", object : AbstractAction() {
            override fun actionPerformed(event: java.awt.event.ActionEvent?) = submit()
        })
        Disposer.register(this, service.subscribeUpdates { update ->
            ApplicationManager.getApplication().invokeLater { handle(update) }
        })
        Disposer.register(this, service.subscribeState { state, detail ->
            ApplicationManager.getApplication().invokeLater {
                status.text = detail ?: state.name.lowercase().replaceFirstChar(Char::uppercase)
                status.foreground = when (state) {
                    AgentProcessService.State.READY -> JBColor(0x2E7D32, 0x81C784)
                    AgentProcessService.State.ERROR -> JBColor(0xC62828, 0xEF9A9A)
                    else -> JBColor.foreground()
                }
            }
        })
    }

    private fun header(): JPanel = JPanel(BorderLayout()).apply {
        add(JPanel(FlowLayout(FlowLayout.LEFT, 8, 0)).apply {
            add(status)
            add(JLabel("•"))
            add(sessionLabel)
            add(JLabel("•"))
            add(contextMeter)
        }, BorderLayout.WEST)
        add(JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply {
            add(JButton("Usage & budgets").apply {
                toolTipText = "Open the Entra-protected hosted usage and budget dashboard"
                addActionListener {
                    val usage = HostedControlPlane.usageUri(System.getenv("HITCHQUILL_CONTROL_PLANE_URL"))
                    if (usage != null) {
                        BrowserUtil.browse(usage)
                    } else {
                        JOptionPane.showMessageDialog(
                            component,
                            "Set HITCHQUILL_CONTROL_PLANE_URL to the approved HTTPS control-plane URL. Local chat remains available without it.",
                            "Hosted HitchQuill is not configured",
                            JOptionPane.INFORMATION_MESSAGE,
                        )
                    }
                }
            })
            add(JButton("History").apply { addActionListener { showHistory() } })
            add(JButton("Queue").apply { addActionListener { showQueue() } })
            add(JButton("Discover models").apply { addActionListener { discoverModels() } })
            add(JButton("Test provider").apply { addActionListener { testProvider() } })
            add(JButton("Harnesses").apply {
                toolTipText = "Inspect the workspace harness catalog; credential values stay in Password Safe"
                addActionListener {
                    service.request("harness/list", com.google.gson.JsonObject().apply {
                        addProperty("workspace", project.basePath ?: ".")
                    }).whenComplete { result, error ->
                        ApplicationManager.getApplication().invokeLater {
                            JOptionPane.showMessageDialog(
                                component,
                                error?.message ?: result?.toString() ?: "No harnesses",
                                "HitchQuill Harnesses",
                                if (error == null) JOptionPane.INFORMATION_MESSAGE else JOptionPane.ERROR_MESSAGE,
                            )
                        }
                    }
                }
            })
            add(JButton("Test harness").apply {
                toolTipText = "Run health and protocol conformance diagnostics"
                addActionListener {
                    val id = JOptionPane.showInputDialog(
                        component,
                        "Harness ID",
                        HitchQuillSettings.getInstance().state.selectedHarnessId,
                    )?.trim().orEmpty()
                    if (id.isNotBlank()) {
                        service.request("harness/test", com.google.gson.JsonObject().apply {
                            addProperty("harnessId", id)
                            add("scopes", com.google.gson.JsonObject().apply {
                                addProperty("workspace", project.basePath ?: ".")
                                addProperty("chat", sessionId)
                            })
                        }).whenComplete { result, error ->
                            ApplicationManager.getApplication().invokeLater {
                                JOptionPane.showMessageDialog(
                                    component,
                                    error?.message ?: result?.toString() ?: "No diagnostics",
                                    "Harness health and conformance",
                                    if (error == null) JOptionPane.INFORMATION_MESSAGE else JOptionPane.ERROR_MESSAGE,
                                )
                            }
                        }
                    }
                }
            })
            add(JButton("Select harness").apply {
                toolTipText = "Select a harness for this chat; active runs cannot switch"
                addActionListener {
                    val id = JOptionPane.showInputDialog(
                        component,
                        "Harness ID for chat ${sessionId.takeLast(8)}",
                        HitchQuillSettings.getInstance().state.selectedHarnessId,
                    )?.trim().orEmpty()
                    if (id.isNotBlank()) {
                        service.request("harness/select", com.google.gson.JsonObject().apply {
                            addProperty("scope", "chat")
                            addProperty("scopeId", sessionId)
                            addProperty("harnessId", id)
                        }).whenComplete { _, error ->
                            ApplicationManager.getApplication().invokeLater {
                                if (error == null) {
                                    HitchQuillSettings.getInstance().state.selectedHarnessId = id
                                    status.text = "Harness: $id"
                                } else {
                                    JOptionPane.showMessageDialog(
                                        component,
                                        error.message,
                                        "Harness selection failed",
                                        JOptionPane.ERROR_MESSAGE,
                                    )
                                }
                            }
                        }
                    }
                }
            })
            add(JButton("Harness diagnostics").apply {
                toolTipText = "Copy redacted catalog/version/trust diagnostics; secrets are omitted"
                addActionListener {
                    service.request("harness/list", com.google.gson.JsonObject().apply {
                        addProperty("workspace", project.basePath ?: ".")
                        addProperty("chat", sessionId)
                    }).whenComplete { result, error ->
                        ApplicationManager.getApplication().invokeLater {
                            if (error == null && result != null) {
                                CopyPasteManager.getInstance().setContents(StringSelection(result.toString()))
                                status.text = "Redacted harness diagnostics copied"
                            } else if (error != null) {
                                JOptionPane.showMessageDialog(
                                    component,
                                    error.message,
                                    "Harness diagnostics failed",
                                    JOptionPane.ERROR_MESSAGE,
                                )
                            }
                        }
                    }
                }
            })
            add(JButton("Verify affected").apply { addActionListener { planVerification() } })
            add(JButton("Processes").apply { addActionListener { showAgentProcesses() } })
            add(JButton("Terminal").apply {
                toolTipText = "Open Rider's integrated terminal with Alt+F12"
                addActionListener {
                    JOptionPane.showMessageDialog(
                        component,
                        "Use Alt+F12 to open Rider's IDE-native terminal. This Rider target does not expose a stable public terminal-creation API, so HitchQuill does not emulate or scrape user terminals. Paste selected output explicitly with +Terminal.",
                        "HitchQuill terminal integration",
                        JOptionPane.INFORMATION_MESSAGE,
                    )
                }
            })
            add(JButton("New session").apply { addActionListener { newSession() } })
            add(JButton("Restart agent").apply { addActionListener { service.restart() } })
        }, BorderLayout.EAST)
    }

    private fun composer(): JPanel = JPanel(BorderLayout(6, 4)).apply {
        add(JPanel(BorderLayout(4, 2)).apply {
            add(JPanel(FlowLayout(FlowLayout.LEFT, 2, 0)).apply {
                add(contextToggle)
                add(attachmentButton("File") { addFileAttachment() })
                add(attachmentButton("Folder") { addFolderAttachment() })
                add(attachmentButton("Symbol") { addSymbolAttachment() })
                add(attachmentButton("Selection") { addSelectionAttachment() })
                add(attachmentButton("Terminal") { addTerminalAttachment() })
                add(attachmentButton("Codebase") { addCodebaseAttachments() })
            }, BorderLayout.NORTH)
            add(attachmentRows, BorderLayout.CENTER)
            add(contextLabel, BorderLayout.EAST)
        }, BorderLayout.NORTH)
        add(JBScrollPane(input), BorderLayout.CENTER)
        add(JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply {
            add(mode)
            add(model)
            add(editPrompt)
            add(retry)
            add(cancel)
            add(send)
        }, BorderLayout.EAST)
    }

    private fun submit() {
        val prompt = input.text.trim()
        if (prompt.isEmpty()) return
        val steering = busy
        lastPrompt = prompt
        if (!steering) beginAssistant()
        input.text = ""
        if (!steering) setBusy(true)
        resolveAttachments().whenComplete { resolved, resolveError ->
            if (resolveError != null) {
                SwingUtilities.invokeLater {
                    appendError(resolveError.cause?.message ?: resolveError.message ?: "Context resolution failed")
                    if (!steering) setBusy(false)
                }
                return@whenComplete
            }
            val context = resolved.toMutableList().apply {
                add(PromptContext(
                    "hitchquill://interaction-mode",
                    "Interaction mode: ${mode.selectedItem}. Honor the behavioral constraints implied by this mode.",
                    "chat-mode",
                ))
            }
            lastContext = context
            SwingUtilities.invokeLater {
                appendMessage("You · ${mode.selectedItem}", prompt, context.filterNot {
                    it.reason == "chat-mode"
                })
                if (steering) appendMeta("Queued steering follow-up")
            }
            service.prompt(sessionId, prompt, context).whenComplete { _, error ->
                if (error != null) SwingUtilities.invokeLater {
                    appendError(error.cause?.message ?: error.message ?: "Prompt was rejected")
                    if (!steering) setBusy(false)
                }
            }
        }
    }

    private fun retry() {
        val prompt = lastPrompt ?: return
        if (busy) return
        appendMeta("Retrying previous prompt")
        beginAssistant()
        setBusy(true)
        service.prompt(sessionId, prompt, lastContext).whenComplete { _, error ->
            if (error != null) SwingUtilities.invokeLater {
                appendError(error.cause?.message ?: error.message ?: "Retry was rejected")
                setBusy(false)
            }
        }
    }

    private fun cancel() {
        if (!busy) return
        cancel.isEnabled = false
        status.text = "Cancelling…"
        service.cancel(sessionId).exceptionally {
            SwingUtilities.invokeLater { appendError(it.message ?: "Cancellation failed") }
            null
        }
    }

    private fun handle(update: SessionUpdate) {
        if (update.sessionId != sessionId) return
        when (val event = update.event) {
            is HitchQuillEvent.Text -> appendAssistantText(event.text)
            is HitchQuillEvent.Tool -> appendStructuredCard(
                "Tool · ${event.tool}",
                event.status,
                event.detail,
            )
            is HitchQuillEvent.Evidence -> appendMeta("${event.criterion}: ${event.artifact}")
            is HitchQuillEvent.Checkpoint -> appendCheckpoint(event)
            is HitchQuillEvent.Task -> appendStructuredCard(
                "Task · ${event.title ?: event.taskId}",
                event.status,
                listOfNotNull(event.detail, event.parentTaskId?.let { "Parent: $it" }).joinToString("\n")
                    .takeIf(String::isNotBlank),
            )
            is HitchQuillEvent.Subagent -> appendStructuredCard(
                "Subagent · ${event.title ?: event.taskId}",
                event.status,
                event.parentTaskId?.let { "Parent: $it" },
            )
            is HitchQuillEvent.ContextProvenance -> appendStructuredCard(
                "Context · ${event.path}",
                event.reason,
                event.freshness,
            )
            is HitchQuillEvent.ContextUsage -> {
                contextMeter.text =
                    "Context ${event.percent.toInt()}% · ${event.estimatedInputTokens}/${event.availableInputTokens}"
                contextMeter.toolTipText =
                    "Estimated model input; compaction strategy: ${event.strategy ?: "default"}"
                contextMeter.foreground = if (event.percent >= 80) {
                    JBColor(0xB26A00, 0xFFB74D)
                } else {
                    JBColor.foreground()
                }
            }
            is HitchQuillEvent.Done -> {
                val usage = listOfNotNull(
                    event.inputTokens?.let { "$it input" },
                    event.outputTokens?.let { "$it output" },
                ).joinToString(", ")
                if (usage.isNotEmpty()) appendMeta("Completed · $usage tokens")
                setBusy(false)
            }
            is HitchQuillEvent.Failure -> {
                appendError(if (event.cancelled) "Request cancelled" else event.message)
                setBusy(false)
            }
            is HitchQuillEvent.Steering -> {
                when (event.status) {
                    "message_queued" -> appendMeta(
                        "Queued follow-up${event.position?.let { " · position $it" }.orEmpty()}",
                    )
                    "message_started" -> {
                        beginAssistant()
                        setBusy(true)
                        appendMeta("Started queued follow-up")
                    }
                    "message_removed" -> appendMeta("Removed queued follow-up")
                    "run_started" -> setBusy(true)
                    "queue_reordered" -> appendMeta("Reordered queued follow-ups")
                }
            }
            is HitchQuillEvent.Approval -> appendApproval(event)
            is HitchQuillEvent.EditPreview -> appendEditPreview(event)
            is HitchQuillEvent.Edit -> appendEdit(event)
            is HitchQuillEvent.Unknown -> appendMeta("Agent event: ${event.type}")
        }
    }

    private fun appendMessage(
        role: String,
        text: String,
        provenance: List<PromptContext> = emptyList(),
    ): JBTextArea {
        val area = JBTextArea(text).apply {
            isEditable = false
            lineWrap = true
            wrapStyleWord = true
            background = JBColor.PanelBackground
            border = BorderFactory.createEmptyBorder(4, 6, 7, 6)
        }
        val actions = JPanel(FlowLayout(FlowLayout.RIGHT, 2, 0)).apply {
            add(JButton("Copy").apply {
                addActionListener {
                    CopyPasteManager.getInstance().setContents(StringSelection(area.text))
                }
            })
        }
        val heading = JPanel(BorderLayout()).apply {
            add(JLabel(role).apply { font = font.deriveFont(Font.BOLD) }, BorderLayout.WEST)
            add(actions, BorderLayout.EAST)
        }
        val card = JPanel(BorderLayout()).apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            border = BorderFactory.createCompoundBorder(
                BorderFactory.createMatteBorder(0, 2, 0, 0, JBColor.border()),
                BorderFactory.createEmptyBorder(4, 4, 6, 4),
            )
            add(heading, BorderLayout.NORTH)
            add(area, BorderLayout.CENTER)
            if (provenance.isNotEmpty()) {
                add(JLabel("<html>Context: ${
                    provenance.joinToString(" · ") {
                        "${escapeHtml(Path.of(it.path).fileName?.toString() ?: it.path)} (${escapeHtml(it.reason)})"
                    }
                }</html>").apply { foreground = JBColor.GRAY }, BorderLayout.SOUTH)
            }
        }
        addCard(card)
        return area
    }

    private fun beginAssistant() {
        activeAssistant = appendMessage("HitchQuill", "Thinking…")
        activeAssistantPlaceholder = true
    }

    private fun appendAssistantText(text: String) {
        val area = activeAssistant ?: appendMessage("HitchQuill", "").also { activeAssistant = it }
        if (activeAssistantPlaceholder) {
            area.text = ""
            activeAssistantPlaceholder = false
        }
        area.append(text)
        area.caretPosition = area.document.length
        scrollToBottom()
    }

    private fun appendMeta(text: String) {
        addCard(JLabel(text).apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            foreground = JBColor.GRAY
            border = BorderFactory.createEmptyBorder(3, 8, 5, 4)
        })
    }

    private fun appendError(text: String) {
        addCard(JLabel("Error: $text").apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            foreground = JBColor(0xC62828, 0xEF9A9A)
            border = BorderFactory.createEmptyBorder(4, 8, 6, 4)
        })
    }

    private fun appendStructuredCard(title: String, statusText: String, detail: String?) {
        addCard(JPanel(BorderLayout(4, 3)).apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            border = BorderFactory.createTitledBorder(title)
            add(JLabel(statusText), BorderLayout.NORTH)
            detail?.let {
                add(JBTextArea(it).apply {
                    isEditable = false
                    lineWrap = true
                    wrapStyleWord = true
                    rows = it.lineSequence().count().coerceIn(1, 8)
                }, BorderLayout.CENTER)
            }
        })
    }

    private fun appendCheckpoint(event: HitchQuillEvent.Checkpoint) {
        val actions = JPanel(FlowLayout(FlowLayout.LEFT, 4, 0))
        val restore = JButton("Restore")
        actions.add(restore)
        val card = JPanel(BorderLayout(4, 3)).apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            border = BorderFactory.createTitledBorder("Checkpoint · ${event.id.take(12)}")
            add(JLabel("${event.paths.size} file(s) captured"), BorderLayout.NORTH)
            add(JBTextArea(event.paths.joinToString("\n")).apply {
                isEditable = false
                rows = event.paths.size.coerceIn(1, 8)
            }, BorderLayout.CENTER)
            add(actions, BorderLayout.SOUTH)
        }
        restore.addActionListener {
            if (JOptionPane.showConfirmDialog(
                    component,
                    "Restore ${event.paths.size} file(s) from this checkpoint?",
                    "Restore HitchQuill checkpoint",
                    JOptionPane.OK_CANCEL_OPTION,
                    JOptionPane.WARNING_MESSAGE,
                ) != JOptionPane.OK_OPTION
            ) return@addActionListener
            restore.isEnabled = false
            service.restoreCheckpoint(event.id).whenComplete { paths, error ->
                SwingUtilities.invokeLater {
                    if (error != null) {
                        restore.isEnabled = true
                        appendError(error.cause?.message ?: error.message ?: "Restore failed")
                    } else {
                        appendMeta("Restored ${paths.size} file(s)")
                    }
                }
            }
        }
        addCard(card)
    }

    private fun appendApproval(event: HitchQuillEvent.Approval) {
        val buttons = JPanel(FlowLayout(FlowLayout.LEFT, 4, 0))
        val card = JPanel(BorderLayout()).apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            border = BorderFactory.createTitledBorder("Approval · ${event.effect}")
            add(JLabel("<html><b>${escapeHtml(event.title)}</b><br>${escapeHtml(event.detail)}</html>"), BorderLayout.CENTER)
            add(buttons, BorderLayout.SOUTH)
        }
        fun decide(approved: Boolean) {
            buttons.components.forEach { it.isEnabled = false }
            service.respondToApproval(event.requestId, approved).exceptionally {
                SwingUtilities.invokeLater { appendError(it.message ?: "Approval response failed") }
                null
            }
        }
        buttons.add(JButton("Approve").apply { addActionListener { decide(true) } })
        buttons.add(JButton("Deny").apply { addActionListener { decide(false) } })
        addCard(card)
    }

    private fun appendEditPreview(event: HitchQuillEvent.EditPreview) {
        val diff = JBTextArea(event.diff).apply {
            isEditable = false
            lineWrap = false
            font = Font(Font.MONOSPACED, Font.PLAIN, font.size)
            rows = event.diff.lineSequence().count().coerceIn(4, 18)
        }
        addCard(JPanel(BorderLayout()).apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            border = BorderFactory.createTitledBorder("Proposed edit · ${event.path}")
            add(JBScrollPane(diff), BorderLayout.CENTER)
        })
    }

    private fun appendEdit(event: HitchQuillEvent.Edit) {
        val buttons = JPanel(FlowLayout(FlowLayout.LEFT, 4, 0))
        val card = JPanel(BorderLayout()).apply {
            alignmentX = JComponent.LEFT_ALIGNMENT
            border = BorderFactory.createTitledBorder("Proposed edit")
            add(JLabel(event.path), BorderLayout.CENTER)
            add(buttons, BorderLayout.SOUTH)
        }
        val preview = JButton("Preview")
        val apply = JButton("Apply")
        val reject = JButton("Reject")
        preview.addActionListener { previewEdit(event) }
        apply.addActionListener {
            if (applyEdit(event)) {
                apply.isEnabled = false
                reject.isEnabled = false
                service.respondToEdit(event.editId, true)
            }
        }
        reject.addActionListener {
            apply.isEnabled = false
            reject.isEnabled = false
            service.respondToEdit(event.editId, false)
        }
        buttons.add(preview)
        buttons.add(apply)
        buttons.add(reject)
        addCard(card)
    }

    private fun previewEdit(event: HitchQuillEvent.Edit) {
        val factory = DiffContentFactory.getInstance()
        DiffManager.getInstance().showDiff(
            project,
            SimpleDiffRequest(
                "HitchQuill edit · ${event.path}",
                factory.create(event.before),
                factory.create(event.after),
                "Current",
                "Proposed",
            ),
        )
    }

    private fun applyEdit(event: HitchQuillEvent.Edit): Boolean {
        val root = project.basePath?.let(Path::of)?.toAbsolutePath()?.normalize() ?: return false
        val target = root.resolve(event.path).normalize()
        if (!target.startsWith(root)) {
            appendError("Refusing edit outside the project: ${event.path}")
            return false
        }
        val file = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(target)
        val document = file?.let { FileDocumentManager.getInstance().getDocument(it) }
        if (document == null) {
            appendError("Cannot apply edit: file is unavailable or binary")
            return false
        }
        if (document.text != event.before) {
            appendError("File changed since the edit was proposed; preview and retry")
            return false
        }
        WriteCommandAction.runWriteCommandAction(project) {
            document.setText(event.after)
        }
        appendMeta("Applied ${event.path}")
        return true
    }

    private fun attachmentButton(label: String, action: () -> Unit) =
        JButton("+$label").apply {
            toolTipText = "Attach $label context"
            addActionListener { action() }
        }

    private fun addFileAttachment() {
        val file = FileChooser.chooseFile(
            FileChooserDescriptor(true, false, false, false, false, false),
            project,
            FileEditorManager.getInstance(project).selectedFiles.firstOrNull(),
        ) ?: return
        attachmentForFile(file, "user-selected-file")?.let(::putAttachment)
    }

    private fun addFolderAttachment() {
        val folder = FileChooser.chooseFile(
            FileChooserDescriptor(false, true, false, false, false, false),
            project,
            project.basePath?.let(LocalFileSystem.getInstance()::findFileByPath),
        ) ?: return
        val root = project.basePath?.let(Path::of)?.toAbsolutePath()?.normalize()
        val files = folder.children.asSequence()
            .filter(VirtualFile::isValid)
            .sortedBy(VirtualFile::getName)
            .take(250)
            .joinToString("\n") { child ->
                val relative = root?.let { base ->
                    runCatching { base.relativize(Path.of(child.path)).toString() }.getOrNull()
                }
                "${if (child.isDirectory) "folder" else "file"}: ${relative ?: child.path}"
            }
        putAttachment(ContextProtocol.localAttachment(
            "folder",
            folder.name,
            projectRelative(folder.path),
            files.ifBlank { "(empty folder)" },
            "user-selected-folder",
            freshness(folder),
        ))
    }

    private fun addSelectionAttachment() {
        val editor = FileEditorManager.getInstance(project).selectedTextEditor ?: run {
            appendError("No text editor is active")
            return
        }
        val content = editor.selectionModel.selectedText?.takeIf(String::isNotBlank) ?: run {
            appendError("Select text in the editor first")
            return
        }
        val file = FileDocumentManager.getInstance().getFile(editor.document) ?: return
        val start = editor.selectionModel.selectionStart
        val end = editor.selectionModel.selectionEnd
        val range = editor.document.contextRange(start, end)
        putAttachment(ContextProtocol.localAttachment(
            "selection",
            "${file.name}:${range.startLine}-${range.endLine}",
            projectRelative(file.path),
            content,
            "user-selection",
            freshness(file),
            range,
        ))
    }

    private fun addSymbolAttachment() {
        val editor = FileEditorManager.getInstance(project).selectedTextEditor ?: run {
            appendError("No text editor is active")
            return
        }
        val psiFile = PsiDocumentManager.getInstance(project).getPsiFile(editor.document) ?: run {
            appendError("The active editor has no symbol model")
            return
        }
        val leaf = psiFile.findElementAt(editor.caretModel.offset)
        val symbol = PsiTreeUtil.getParentOfType(leaf, PsiNamedElement::class.java, false) ?: run {
            appendError("No symbol found at the caret")
            return
        }
        val range = symbol.textRange ?: return
        val file = psiFile.virtualFile ?: return
        putAttachment(ContextProtocol.localAttachment(
            "symbol",
            "${symbol.name ?: "symbol"} — ${file.name}",
            projectRelative(file.path),
            symbol.text,
            "rider-symbol:${symbol.name ?: "anonymous"}",
            freshness(file),
            editor.document.contextRange(range.startOffset, range.endOffset),
        ))
    }

    private fun addTerminalAttachment() {
        val area = JBTextArea(12, 70).apply {
            lineWrap = false
            emptyText.text = "Paste the relevant terminal output"
        }
        if (JOptionPane.showConfirmDialog(
                component,
                JBScrollPane(area),
                "Attach terminal output",
                JOptionPane.OK_CANCEL_OPTION,
                JOptionPane.PLAIN_MESSAGE,
            ) != JOptionPane.OK_OPTION || area.text.isBlank()
        ) return
        putAttachment(ContextProtocol.localAttachment(
            "terminal",
            "Terminal output",
            "hitchquill://rider/terminal",
            area.text,
            "user-provided-terminal",
        ))
    }

    private fun addCodebaseAttachments() {
        val query = JOptionPane.showInputDialog(component, "Search query", "Attach codebase context", JOptionPane.PLAIN_MESSAGE)
            ?.trim()?.takeIf(String::isNotEmpty) ?: return
        val search = contextInput(query)
        status.text = "Searching codebase…"
        service.searchContext(search).whenComplete { result, error ->
            SwingUtilities.invokeLater {
                if (error != null) {
                    appendError(error.cause?.message ?: error.message ?: "Context search failed")
                    return@invokeLater
                }
                val choices = JList(result.items.map(::attachmentSummary).toTypedArray()).apply {
                    selectionMode = javax.swing.ListSelectionModel.MULTIPLE_INTERVAL_SELECTION
                    if (model.size > 0) setSelectionInterval(0, minOf(4, model.size - 1))
                }
                if (JOptionPane.showConfirmDialog(
                        component,
                        JBScrollPane(choices),
                        "Select context · ${result.estimatedTokens} estimated tokens",
                        JOptionPane.OK_CANCEL_OPTION,
                        JOptionPane.PLAIN_MESSAGE,
                    ) != JOptionPane.OK_OPTION
                ) return@invokeLater
                attachments.entries.removeIf { it.value.provenance.source != "rider" }
                choices.selectedIndices.toList().mapNotNull { result.items.getOrNull(it) }.forEach(::putAttachment)
                remoteSearch = search
                renderAttachments()
                status.text = "Attached ${choices.selectedIndices.size} search result(s)"
            }
        }
    }

    private fun resolveAttachments(): CompletableFuture<List<PromptContext>> {
        val active = captureContext()
        val local = (attachments.values + active).distinctBy(ContextAttachment::id)
        val remote = local.filter { it.provenance.source != "rider" }
        val direct = local.filter { it.provenance.source == "rider" }
        val remainingBudget = (16_000 - direct.sumOf(ContextAttachment::estimatedTokens)).coerceAtLeast(1)
        val resolved = if (remote.isEmpty()) {
            CompletableFuture.completedFuture(ContextResult(emptyList(), emptyList(), 0, 16_000))
        } else {
            val input = remoteSearch
                ?: return CompletableFuture.failedFuture(IllegalStateException("Search context is no longer resolvable"))
            service.resolveContext(input, remote.map(ContextAttachment::id), tokenBudget = remainingBudget)
        }
        return resolved.thenApply { result ->
            val combined = direct + result.items
            val secretCount = combined.count { it.sensitivity == "secret" }
            if (secretCount > 0) SwingUtilities.invokeLater {
                appendMeta("Excluded $secretCount secret-classified attachment(s)")
            }
            var used = 0
            var budgetOmissions = 0
            combined.mapNotNull { item ->
                val safe = ContextProtocol.safePromptContext(item) ?: return@mapNotNull null
                if (used + item.estimatedTokens > 16_000) {
                    budgetOmissions++
                    return@mapNotNull null
                }
                used += item.estimatedTokens
                safe
            }.also {
                if (budgetOmissions > 0) SwingUtilities.invokeLater {
                    appendMeta("Omitted $budgetOmissions attachment(s) outside the 16,000-token budget")
                }
            }
        }
    }

    private fun putAttachment(item: ContextAttachment) {
        attachments[item.id] = item
        renderAttachments()
    }

    private fun renderAttachments() {
        attachmentRows.removeAll()
        attachments.values.forEach { item ->
            attachmentRows.add(JPanel(BorderLayout(4, 0)).apply {
                alignmentX = JComponent.LEFT_ALIGNMENT
                border = BorderFactory.createEmptyBorder(1, 4, 1, 2)
                add(JLabel("<html>${escapeHtml(attachmentSummary(item))}</html>").apply {
                    toolTipText = "<html>${escapeHtml(item.provenance.path)}<br>" +
                        "${escapeHtml(item.provenance.source)} · ${escapeHtml(item.provenance.reason)}<br>" +
                        "Fresh: ${escapeHtml(item.provenance.freshness)}</html>"
                }, BorderLayout.CENTER)
                add(JButton("×").apply {
                    toolTipText = "Remove attachment"
                    addActionListener {
                        attachments.remove(item.id)
                        renderAttachments()
                    }
                }, BorderLayout.EAST)
            })
        }
        attachmentRows.revalidate()
        attachmentRows.repaint()
    }

    private fun attachmentSummary(item: ContextAttachment): String = buildString {
        append("[${item.kind}] ${item.label} · ${item.estimatedTokens} tokens")
        append(" · ${item.sensitivity}")
        if (item.truncated) append(" · truncated from ${item.originalEstimatedTokens ?: "?"}")
        append(" · ${item.provenance.source}/${item.provenance.reason}")
        append(" · ${item.provenance.freshness}")
    }

    private fun attachmentForFile(file: VirtualFile, reason: String): ContextAttachment? {
        if (file.isDirectory || !file.isValid) return null
        val document = FileDocumentManager.getInstance().getDocument(file) ?: return null
        return ContextProtocol.localAttachment(
            "file",
            file.name,
            projectRelative(file.path),
            document.text,
            reason,
            freshness(file),
        )
    }

    private fun contextInput(query: String): ContextSearchInput = ContextSearchInput(
        query = query,
        includeGitState = true,
        diagnostics = collectDiagnostics(),
        recentEdits = collectRecentEdits(),
    )

    private fun collectDiagnostics(): List<ClientDiagnostic> {
        val manager = FileDocumentManager.getInstance()
        return FileEditorManager.getInstance(project).allEditors.asSequence().flatMap { fileEditor ->
            val file = fileEditor.file
            val document = manager.getDocument(file) ?: return@flatMap emptySequence()
            DocumentMarkupModel.forDocument(document, project, false).allHighlighters.asSequence()
                .mapNotNull { marker ->
                    val message = marker.errorStripeTooltip?.toString()?.takeIf(String::isNotBlank)
                        ?: return@mapNotNull null
                    val key = marker.textAttributesKey?.externalName.orEmpty().lowercase()
                    val severity = when {
                        "error" in key -> "error"
                        "warning" in key || "weak_warning" in key -> "warning"
                        else -> "information"
                    }
                    ClientDiagnostic(
                        projectRelative(file.path),
                        message,
                        severity,
                        document.contextRange(marker.startOffset, marker.endOffset),
                        freshness(file),
                    )
                }
        }.take(200).toList()
    }

    private fun collectRecentEdits(): List<ClientRecentEdit> {
        val manager = FileDocumentManager.getInstance()
        return manager.unsavedDocuments.mapNotNull { document ->
            val file = manager.getFile(document) ?: return@mapNotNull null
            ClientRecentEdit(
                projectRelative(file.path),
                document.text.take(16_000),
                editedAt = Instant.now().toString(),
            )
        }.take(50)
    }

    private fun Document.contextRange(startOffset: Int, endOffset: Int): ContextRange {
        val safeStart = startOffset.coerceIn(0, textLength)
        val safeEnd = endOffset.coerceIn(safeStart, textLength)
        val startLine = getLineNumber(safeStart)
        val endLine = getLineNumber(safeEnd)
        return ContextRange(
            startLine + 1,
            safeStart - getLineStartOffset(startLine),
            endLine + 1,
            safeEnd - getLineStartOffset(endLine),
        )
    }

    private fun projectRelative(path: String): String {
        val root = project.basePath?.let(Path::of)?.toAbsolutePath()?.normalize() ?: return path
        val target = Path.of(path).toAbsolutePath().normalize()
        return if (target.startsWith(root)) root.relativize(target).toString().replace('\\', '/') else path
    }

    private fun freshness(file: VirtualFile): String =
        Instant.ofEpochMilli(file.timeStamp).toString()

    private fun captureContext(): List<ContextAttachment> {
        if (!contextToggle.isSelected) return emptyList()
        val selected = FileEditorManager.getInstance(project).selectedFiles.firstOrNull() ?: return emptyList()
        return listOfNotNull(attachmentForFile(selected, "active-editor"))
    }

    private fun refreshContextLabel() {
        val selected = FileEditorManager.getInstance(project).selectedFiles.firstOrNull()
        contextLabel.text = when {
            !contextToggle.isSelected -> "Context off"
            selected == null -> "No active file"
            else -> selected.name
        }
    }

    private fun setBusy(value: Boolean) {
        busy = value
        send.isEnabled = true
        cancel.isEnabled = value
        retry.isEnabled = !value && lastPrompt != null
        editPrompt.isEnabled = !value && lastPrompt != null
        if (!value) {
            activeAssistant = null
            activeAssistantPlaceholder = false
        }
    }

    private fun showQueue() {
        service.listSteeringQueue(sessionId).whenComplete { queue, error ->
            SwingUtilities.invokeLater {
                if (error != null) {
                    appendError(error.cause?.message ?: error.message ?: "Could not load queue")
                    return@invokeLater
                }
                if (queue.isEmpty()) {
                    appendMeta("No queued follow-ups")
                    return@invokeLater
                }
                val list = JList(queue.mapIndexed { index, item ->
                    "${index + 1}. ${item.prompt.replace('\n', ' ').take(90)}"
                }.toTypedArray()).apply { selectedIndex = 0 }
                val choice = JOptionPane.showOptionDialog(
                    component,
                    JBScrollPane(list),
                    "Queued steering messages",
                    JOptionPane.DEFAULT_OPTION,
                    JOptionPane.PLAIN_MESSAGE,
                    null,
                    arrayOf("Edit", "Remove", "Move up", "Move down", "Close"),
                    "Close",
                )
                val selected = queue.getOrNull(list.selectedIndex) ?: return@invokeLater
                val action = when (choice) {
                    0 -> {
                        val changed = JOptionPane.showInputDialog(
                            component,
                            "Edit queued follow-up",
                            selected.prompt,
                        )?.trim()
                        if (changed.isNullOrEmpty()) return@invokeLater
                        service.updateSteeringMessage(sessionId, selected.id, changed)
                    }
                    1 -> service.removeSteeringMessage(sessionId, selected.id)
                    2 -> service.reorderSteeringMessage(
                        sessionId,
                        selected.id,
                        (selected.position - 1).coerceAtLeast(0),
                    )
                    3 -> service.reorderSteeringMessage(
                        sessionId,
                        selected.id,
                        (selected.position + 1).coerceAtMost(queue.lastIndex),
                    )
                    else -> return@invokeLater
                }
                action.whenComplete { _, actionError ->
                    SwingUtilities.invokeLater {
                        if (actionError != null) appendError(
                            actionError.cause?.message ?: actionError.message
                            ?: "Queue update failed",
                        ) else showQueue()
                    }
                }
            }
        }
    }

    private fun newSession() {
        if (busy) service.cancel(sessionId)
        sessionId = newSessionId()
        messages.removeAll()
        messages.revalidate()
        messages.repaint()
        lastPrompt = null
        lastContext = emptyList()
        attachments.clear()
        remoteSearch = null
        renderAttachments()
        setBusy(false)
        updateSessionLabel()
        appendMeta("New local session")
    }

    private fun showHistory() {
        service.listSessions().whenComplete { sessions, error ->
            SwingUtilities.invokeLater {
                if (error != null) {
                    appendError(error.cause?.message ?: error.message ?: "Could not load history")
                    return@invokeLater
                }
                val sorted = sessions.sortedByDescending { it.updatedAt.orEmpty() }
                val list = JList(sorted.map { session ->
                    val title = session.messages.firstOrNull { it.role == "user" }?.content
                        ?.replace('\n', ' ')?.take(64) ?: "New conversation"
                    "$title · ${session.updatedAt.orEmpty()}"
                }.toTypedArray())
                if (JOptionPane.showConfirmDialog(
                        component,
                        JBScrollPane(list),
                        "HitchQuill session history",
                        JOptionPane.OK_CANCEL_OPTION,
                        JOptionPane.PLAIN_MESSAGE,
                    ) == JOptionPane.OK_OPTION && list.selectedIndex >= 0
                ) {
                    reopenSession(sorted[list.selectedIndex].id)
                }
            }
        }
    }

    private fun reopenSession(id: String) {
        service.getSession(id).whenComplete { session, error ->
            SwingUtilities.invokeLater {
                if (error != null || session == null) {
                    appendError(error?.cause?.message ?: error?.message ?: "Session not found")
                    return@invokeLater
                }
                sessionId = session.id
                messages.removeAll()
                session.messages.forEach { message ->
                    appendMessage(
                        when (message.role) {
                            "user" -> "You"
                            "assistant" -> "HitchQuill"
                            else -> message.role.replaceFirstChar(Char::uppercase)
                        },
                        message.content,
                    )
                }
                messages.revalidate()
                messages.repaint()
                setBusy(false)
                updateSessionLabel()
                lastContext = emptyList()
                appendMeta(
                    if (session.interrupted) {
                        "Recovered interrupted conversation; edit or retry the last prompt"
                    } else {
                        "Conversation restored"
                    },
                )
                lastPrompt = session.messages.lastOrNull { it.role == "user" }?.content
                retry.isEnabled = lastPrompt != null
                editPrompt.isEnabled = lastPrompt != null
            }
        }
    }

    private fun discoverModels() {
        status.text = "Discovering models…"
        service.listModels().whenComplete { models, error ->
            SwingUtilities.invokeLater {
                if (error != null) {
                    appendError(error.cause?.message ?: error.message ?: "Model discovery failed")
                    return@invokeLater
                }
                val choices = models.map { it.id }.distinct()
                model.removeAllItems()
                choices.forEach(model::addItem)
                HitchQuillSettings.getInstance().state.model.takeIf(choices::contains)?.let {
                    model.selectedItem = it
                }
                status.text = "Discovered ${choices.size} model(s)"
                model.showPopup()
            }
        }
    }

    private fun testProvider() {
        status.text = "Testing provider…"
        service.testProvider().whenComplete { result, error ->
            SwingUtilities.invokeLater {
                if (error != null) appendError(
                    error.cause?.message ?: error.message ?: "Provider test failed",
                ) else appendMeta(result)
            }
        }
    }

    private fun planVerification() {
        status.text = "Planning affected checks…"
        service.planAffectedVerification().whenComplete { result, error ->
            SwingUtilities.invokeLater {
                if (error != null) appendError(
                    error.cause?.message ?: error.message ?: "Verification planning failed",
                ) else appendStructuredCard(
                    "Affected-change verification",
                    result.asJsonObject.get("confidence")?.asString ?: "unknown confidence",
                    result.asJsonObject.getAsJsonArray("checks")?.joinToString("\n") {
                        val check = it.asJsonObject
                        "${check.get("label")?.asString}: ${check.get("reason")?.asString}"
                    } ?: "No checks selected",
                )
            }
        }
    }

    private fun showAgentProcesses() {
        service.listAgentTerminals().whenComplete { result, error ->
            SwingUtilities.invokeLater {
                if (error != null) appendError(
                    error.cause?.message ?: error.message ?: "Could not list agent processes",
                ) else appendStructuredCard(
                    "Agent-owned processes",
                    "${result.asJsonArray.size()} process(es)",
                    result.asJsonArray.joinToString("\n") {
                        val process = it.asJsonObject
                        "${process.get("title")?.asString ?: process.get("id")?.asString} · ${process.get("status")?.asString}"
                    },
                )
            }
        }
    }

    private fun updateSessionLabel() {
        sessionLabel.text = "Session ${sessionId.takeLast(8)}"
    }

    private fun addCard(component: JComponent) {
        messages.add(component)
        messages.revalidate()
        messages.repaint()
        scrollToBottom()
    }

    private fun scrollToBottom() {
        SwingUtilities.invokeLater {
            scroll.verticalScrollBar.value = scroll.verticalScrollBar.maximum
        }
    }

    override fun dispose() = Unit

    private companion object {
        fun newSessionId(): String = "rider-${UUID.randomUUID()}"
        fun escapeHtml(value: String): String = value
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
    }
}
