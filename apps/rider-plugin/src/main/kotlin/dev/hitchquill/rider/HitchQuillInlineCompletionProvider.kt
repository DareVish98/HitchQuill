package dev.hitchquill.rider

import com.intellij.codeInsight.inline.completion.InlineCompletionEvent
import com.intellij.codeInsight.inline.completion.InlineCompletionProvider
import com.intellij.codeInsight.inline.completion.InlineCompletionProviderID
import com.intellij.codeInsight.inline.completion.InlineCompletionRequest
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionGrayTextElement
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSingleSuggestion
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSuggestion
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.psi.PsiDocumentManager
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.coroutineContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class HitchQuillInlineCompletionProvider : InlineCompletionProvider {
    override val id = InlineCompletionProviderID(HitchQuillInlineCompletionProvider::class.java.name)

    override fun isEnabled(event: InlineCompletionEvent): Boolean =
        HitchQuillSettings.getInstance().state.completionEnabled &&
            (event is InlineCompletionEvent.DocumentChange ||
                event is InlineCompletionEvent.DirectCall ||
                event is InlineCompletionEvent.ManualCall)

    override suspend fun getSuggestion(request: InlineCompletionRequest): InlineCompletionSuggestion {
        val settings = HitchQuillSettings.getInstance().state
        delay(settings.completionDebounceMs.toLong())
        coroutineContext.ensureActive()
        val project = request.editor.project ?: return InlineCompletionSuggestion.Empty
        val offset = request.endOffset
        if (offset !in 0..request.document.textLength) return InlineCompletionSuggestion.Empty
        val text = request.document.charsSequence
        val prefix = text.subSequence(
            (offset - settings.completionPrefixCharacters).coerceAtLeast(0),
            offset,
        ).toString()
        val suffix = text.subSequence(
            offset,
            (offset + settings.completionSuffixCharacters).coerceAtMost(text.length),
        ).toString()
        val operation = project.getService(AgentProcessService::class.java).completeInline(
            path = FileDocumentManager.getInstance().getFile(request.document)?.path ?: "untitled",
            language = PsiDocumentManager.getInstance(project)
                .getPsiFile(request.document)?.language?.id ?: "unknown",
            prefix = prefix,
            suffix = suffix,
        )
        val completion = suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation {
                operation.result.cancel(true)
                project.getService(AgentProcessService::class.java)
                    .cancelInline(operation.requestId)
            }
            operation.result.whenComplete { value, error ->
                if (error != null) continuation.resumeWithException(error)
                else continuation.resume(value)
            }
        }.trimEnd()
        coroutineContext.ensureActive()
        if (completion.isBlank()) return InlineCompletionSuggestion.Empty
        return InlineCompletionSingleSuggestion.build {
            emit(InlineCompletionGrayTextElement(completion))
        }
    }
}
