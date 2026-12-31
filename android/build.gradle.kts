plugins {
    id("com.android.application") version "8.13.2"
}

android {
    namespace = "ru.endls.board"
    compileSdk = 35
    defaultConfig {
        applicationId = "ru.endls.board"
        minSdk = 26
        targetSdk = 35
        versionCode = 9
        versionName = "0.3.0"
    }
    sourceSets["main"].apply {
        manifest.srcFile("AndroidManifest.xml")
        java.setSrcDirs(listOf("src/ru"))
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
