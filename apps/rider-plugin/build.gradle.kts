import org.jetbrains.intellij.platform.gradle.TestFrameworkType
import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType

plugins {
    kotlin("jvm") version "2.2.21"
    id("org.jetbrains.intellij.platform") version "2.10.4"
}

group = "dev.hitchquill"
version = providers.environmentVariable("HITCHQUILL_VERSION").getOrElse("0.1.0")

repositories {
    if (System.getenv("CI") == "true") {
        maven("https://cache-redirector.jetbrains.com/maven-central")
    } else {
        mavenCentral()
    }
    intellijPlatform { defaultRepositories() }
}

dependencies {
    intellijPlatform {
        rider("2025.3") {
            useInstaller = false
        }
        pluginVerifier()
        zipSigner()
        testFramework(TestFrameworkType.Platform)
    }
    testImplementation(kotlin("test"))
    testImplementation("junit:junit:4.13.2")
}

kotlin {
    jvmToolchain(21)
}

sourceSets {
    main {
        resources.srcDir(layout.buildDirectory.dir("generated-resources"))
    }
}

val bundleAgent = tasks.register<Exec>("bundleAgent") {
    val repository = projectDir.resolve("../..")
    workingDir(repository)
    commandLine(
        System.getenv("HITCHQUILL_NODE_BINARY") ?: "node",
        repository.resolve("scripts/bundle-agent.mjs").absolutePath,
    )
}

tasks.processResources {
    dependsOn(bundleAgent)
}

intellijPlatform {
    pluginConfiguration {
        name = "HitchQuill"
        version = project.version.toString()
        ideaVersion {
            sinceBuild = "253"
        }
    }
    pluginVerification {
        ides {
            create(IntelliJPlatformType.Rider, "2025.3") {
                useInstaller = false
            }
        }
    }
    signing {
        certificateChain = providers.environmentVariable("JETBRAINS_CERTIFICATE_CHAIN")
        privateKey = providers.environmentVariable("JETBRAINS_PRIVATE_KEY")
        password = providers.environmentVariable("JETBRAINS_PRIVATE_KEY_PASSWORD")
    }
}

tasks.test {
    useJUnitPlatform()
}
