pluginManagement {
    repositories {
        maven("https://cache-redirector.jetbrains.com/maven-central")
        if (System.getenv("CI") == "true") {
            maven("https://cache-redirector.jetbrains.com/plugins.gradle.org/m2")
        }
        gradlePluginPortal()
        mavenCentral()
        maven("https://cache-redirector.jetbrains.com/intellij-dependencies")
    }
}

rootProject.name = "hitchquill-rider"
