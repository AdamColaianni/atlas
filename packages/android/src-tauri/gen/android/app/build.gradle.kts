import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// "Atlas sample", an app of its own full of made-up data, beside the real one (scripts/build-apk.sh). What is kept, and
// whatever the manifest names after the app's id, follows the id. The Kotlin and Rust names do not change.
val isSample = System.getenv("ATLAS_SAMPLE") == "1"

android {
    compileSdk = 37
    namespace = "app.atlas.android"
    defaultConfig {
        applicationId = if (isSample) "app.atlas.android.sample" else "app.atlas.android"
        minSdk = 26
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    // The name under the icon, over the one in src/main.
    if (isSample) listOf("debug", "release").forEach { sourceSets.getByName(it).res.srcDir("src/sample/res") }
    buildTypes {
        getByName("debug") {
            // Only `ATLAS_DEBUGGABLE=1` builds this one (scripts/build-apk.sh), for `adb shell run-as`, the log, and webview
            // debugging. Android runs a debuggable app's code slowly. The key and the app's id are those of the other.
            isDebuggable = System.getenv("ATLAS_DEBUGGABLE") == "1"
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            // For the APK that scripts/build-apk.sh makes: the debug key, always the same, so it installs over the last one and
            // keeps its data. Without this the APK is not signed at all.
            if (System.getenv("ATLAS_DEBUG_KEY") == "1") signingConfig = signingConfigs.getByName("debug")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        buildConfig = true
        compose = true
    }
    testOptions {
        unitTests.isIncludeAndroidResources = true
        unitTests.all { it.systemProperty("atlas.screens", rootDir.resolve("../../../out/screens").path) }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation(project(":ui"))
    implementation("androidx.webkit:webkit:1.16.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.17")
}

apply(from = file("tauri.build.gradle.kts"))
