// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import java.io.File

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// Single source of truth for the Android app version (read by CI and release.yml).
val appVersion = "1.0.0-rc.31"

fun semverCode(v: String): Int {
    val parts = v.split("-", limit = 2)
    val nums = parts[0].split(".").map { it.toInt() }
    val rc = if (parts.size > 1 && parts[1].startsWith("rc.")) {
        parts[1].removePrefix("rc.").toInt().coerceIn(0, 98)
    } else {
        99
    }
    return nums[0] * 1_000_000 + nums[1] * 10_000 + nums[2] * 100 + rc
}

fun releaseEnv(): Map<String, String> {
    val envFile = rootProject.file("../.github/release.env")
    if (!envFile.exists()) return emptyMap()
    return envFile.readLines()
        .map { it.trim() }
        .filter { it.isNotEmpty() && !it.startsWith("#") && it.contains("=") }
        .associate {
            val (k, v) = it.split("=", limit = 2)
            k.trim() to v.trim()
        }
}

val defaults = releaseEnv()
fun cfg(name: String, fallback: String): String =
    System.getenv(name)?.takeIf { it.isNotBlank() } ?: defaults[name] ?: fallback

val defaultServer = cfg("BURAQ_DEFAULT_SERVER", "https://staging-api.buraq.fly")
val defaultAppUrl = cfg("VITE_APP_URL", "https://staging-app.buraq.fly")
val defaultMarketingUrl = cfg("BURAQ_HOMEPAGE", "https://staging.buraq.fly")
val defaultReceiveUrl = cfg("WEB_RECEIVE_URL", "https://staging-s.buraq.fly")
val defaultReleaseKey = cfg("BURAQ_RELEASE_KEY", "")
val defaultStage = cfg("WEB_STAGE", "")
val receiveHost = defaultReceiveUrl.removePrefix("https://").removePrefix("http://").substringBefore("/")

android {
    namespace = "fly.buraq.android"
    compileSdk = 35
    buildToolsVersion = "35.0.1"

    defaultConfig {
        applicationId = "fly.buraq.android"
        minSdk = 29
        targetSdk = 35
        versionCode = semverCode(appVersion)
        versionName = appVersion

        buildConfigField("String", "BURAQ_DEFAULT_SERVER", "\"$defaultServer\"")
        buildConfigField("String", "BURAQ_APP_URL", "\"$defaultAppUrl\"")
        buildConfigField("String", "BURAQ_MARKETING_URL", "\"$defaultMarketingUrl\"")
        buildConfigField("String", "BURAQ_RECEIVE_URL", "\"$defaultReceiveUrl\"")
        buildConfigField("String", "BURAQ_RELEASE_KEY", "\"$defaultReleaseKey\"")
        buildConfigField("String", "BURAQ_STAGE", "\"$defaultStage\"")

        manifestPlaceholders["buraqReceiveHost"] = receiveHost

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    // Required for reproducible APKs: never inject Google encrypted dependency metadata.
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }

    signingConfigs {
        val ksPath = System.getenv("BURAQ_ANDROID_KEYSTORE")
        if (!ksPath.isNullOrBlank() && File(ksPath).exists()) {
            create("release") {
                storeFile = File(ksPath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: ""
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: ""
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: ""
                enableV1Signing = false
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfigs.findByName("release")?.let {
                signingConfig = it
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        jniLibs {
            // Keep .so libraries uncompressed and 16 KB page-aligned for Android 15+ devices.
            useLegacyPackaging = false
        }
        resources {
            excludes += setOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "/META-INF/versions/9/OSGI-INF/MANIFEST.MF",
            )
        }
    }

    sourceSets {
        getByName("main") {
            java.srcDir("src/main/generated")
        }
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.androidx.credentials)
    implementation(libs.androidx.credentials.play.services)
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.camera.core)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)
    implementation(libs.zxing.core)
    implementation(libs.jna) {
        artifact {
            type = "aar"
        }
    }
    debugImplementation(libs.androidx.compose.ui.tooling)
    testImplementation(libs.junit)
}
