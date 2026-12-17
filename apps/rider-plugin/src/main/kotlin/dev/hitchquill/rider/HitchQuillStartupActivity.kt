package dev.hitchquill.rider

import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity

class HitchQuillStartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        if (System.getenv("HITCHQUILL_AGENT_AUTOSTART") == "true") {
            project.getService(AgentProcessService::class.java).start()
        }
    }
}
