plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "com.omp.phone"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.omp.phone"
        minSdk = 26 // Android 8.0 — нижняя граница поддержки
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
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
    }

    // Build info: the profile screen reads the version from com.omp.phone.BuildInfo,
    // so no version literal lives in Kotlin code (docs/CONVENTIONS.md: no magic values).
    val injectBuildInfo = tasks.register("injectBuildInfo") {
        inputs.property("appVersion", defaultConfig.versionName)
        doLast {
            val file = File(projectDir, "src/main/java/com/omp/phone/BuildInfo.kt")
            if (file.exists()) {
                val text = file.readText()
                if (!text.contains("\"${defaultConfig.versionName}\"")) {
                    file.writeText(text.replace("__OMP_VERSION__", defaultConfig.versionName!!))
                }
            }
        }
    }

    tasks.matching { it.name.startsWith("compile") && it.name.endsWith("Kotlin") }.configureEach { dependsOn(injectBuildInfo) }

    // Дизайн-токены генерируются из packages/design (`npm run tokens`).
    // Тема mobile общая с iOS: один источник правды для телефонов и планшетов.
    sourceSets["main"].java.srcDir("../../../packages/design/build/android/mobile/kotlin")
    sourceSets["main"].res.srcDirs(
        "src/main/res",
        "../../../packages/design/build/android/mobile/res",
    )
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.activity.compose)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)

    debugImplementation(libs.androidx.compose.ui.tooling)

    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
}
