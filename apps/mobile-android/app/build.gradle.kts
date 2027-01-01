import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.zip.ZipFile

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

val canicodeVersionCode = (findProperty("canicodeVersionCode") as String?)?.toIntOrNull() ?: 2
val canicodeVersionName = (findProperty("canicodeVersionName") as String?) ?: "2.6.0"
val canicodeJniLibsDir = (findProperty("canicodeJniLibsDir") as String?)
    ?.takeIf { it.isNotBlank() }
    ?.let { file(it) }
    ?: layout.buildDirectory.dir("stagedJniLibs").get().asFile

android {
    namespace = "dev.canicode.mobile"
    compileSdk = 37
    buildToolsVersion = "37.0.0"

    defaultConfig {
        applicationId = "dev.canicode.mobile"
        minSdk = 24
        targetSdk = 36
        versionCode = canicodeVersionCode
        versionName = canicodeVersionName
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        ndk {
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    sourceSets {
        getByName("main") {
            jniLibs.directories.add(canicodeJniLibsDir.absolutePath)
        }
    }

    val ksFile = (findProperty("canicodeKeystoreFile") as String?) ?: System.getenv("ANDROID_KEYSTORE_FILE")
    val ksPass = (findProperty("canicodeKeystorePassword") as String?) ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")
    val ksAlias = (findProperty("canicodeKeyAlias") as String?) ?: System.getenv("ANDROID_KEY_ALIAS")
    val keyPass = (findProperty("canicodeKeyPassword") as String?) ?: System.getenv("ANDROID_KEY_PASSWORD") ?: ksPass

    signingConfigs {
        if (!ksFile.isNullOrBlank() && !ksPass.isNullOrBlank() && !ksAlias.isNullOrBlank()) {
            create("release") {
                storeFile = file(ksFile)
                storePassword = ksPass
                keyAlias = ksAlias
                keyPassword = keyPass
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        jniLibs {
            useLegacyPackaging = false
            excludes += listOf(
                "**/libghostty*.so",
                "**/libbarhopper*.so",
                "**/libmlkit*.so",
                "**/libexpo*.so",
                "**/libreact*.so",
                "**/libhermes*.so",
                "**/libNitro*.so",
            )
        }
        resources {
            excludes += listOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "META-INF/DEPENDENCIES",
            )
        }
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
            all {
                val hostFfiDir = findProperty("canicodeHostFfiDir") as String?
                if (!hostFfiDir.isNullOrBlank()) {
                    it.systemProperty("jna.library.path", hostFfiDir)
                }
            }
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.camera.core)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.okhttp)
    implementation("${libs.jna.android.get().module}:${libs.jna.android.get().version}@aar")

    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.androidx.test.core)
    testImplementation(libs.androidx.work.testing)
    testImplementation(libs.jna.android)

    androidTestImplementation(libs.androidx.test.core)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.work.testing)
    androidTestImplementation(libs.kotlinx.coroutines.test)
}

val verifyNoForbiddenDependencies by tasks.registering {
    group = "verification"
    description = "Fails if Play Services, Firebase, MLKit, Expo, or React Native enter the release classpath."
    doLast {
        val forbiddenPrefixes = listOf(
            "com.google.android.gms:",
            "com.google.firebase:",
            "com.google.mlkit:",
            "host.exp.exponent:",
            "expo.modules:",
            "com.facebook.react:",
        )
        val releaseConfig = configurations.getByName("releaseRuntimeClasspath")
        val offending = releaseConfig.resolvedConfiguration.resolvedArtifacts
            .map { "${it.moduleVersion.id.group}:${it.moduleVersion.id.name}:${it.moduleVersion.id.version}" }
            .filter { coord -> forbiddenPrefixes.any { coord.startsWith(it) } }
        if (offending.isNotEmpty()) {
            throw GradleException("Forbidden dependencies found in releaseRuntimeClasspath: $offending")
        }
    }
}

val verifyApkNativeLibs by tasks.registering {
    group = "verification"
    description = "Verifies packaged APK ABIs contain libcanicode_mobile_ffi.so and zero forbidden native libs."
    mustRunAfter("assembleRelease")
    doLast {
        val apkPath = (findProperty("canicodeApkPath") as String?)
            ?: layout.buildDirectory.file("outputs/apk/release/app-release-unsigned.apk").get().asFile.absolutePath
        val apkFile = file(apkPath)
        if (!apkFile.isFile) {
            throw GradleException("APK not found at $apkPath")
        }
        val forbiddenPatterns = listOf("ghostty", "barhopper", "mlkit", "expo", "react", "hermes", "nitro", "gms")
        ZipFile(apkFile).use { zip ->
            val soEntries = zip.entries().asSequence()
                .map { it.name }
                .filter { it.startsWith("lib/") && it.endsWith(".so") }
                .toList()
            for (abi in listOf("arm64-v8a", "x86_64")) {
                val abiLibs = soEntries.filter { it.startsWith("lib/$abi/") }
                if ("lib/$abi/libcanicode_mobile_ffi.so" !in abiLibs) {
                    throw GradleException("Missing lib/$abi/libcanicode_mobile_ffi.so in $apkPath (found: $abiLibs)")
                }
                val forbidden = abiLibs.filter { lib -> forbiddenPatterns.any { lib.lowercase().contains(it) } }
                if (forbidden.isNotEmpty()) {
                    throw GradleException("Forbidden native libraries in $abi: $forbidden")
                }
            }
        }
    }
}

tasks.named("check") {
    dependsOn(verifyNoForbiddenDependencies)
}
