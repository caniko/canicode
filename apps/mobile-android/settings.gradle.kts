pluginManagement {
    val offlineMaven = providers.gradleProperty("canicodeMavenRepo").orNull
    repositories {
        if (!offlineMaven.isNullOrBlank()) {
            offlineMaven.split(",").map(String::trim).filter(String::isNotEmpty).forEach { repoPath ->
                maven { url = uri(repoPath) }
            }
        }
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    val offlineMaven = providers.gradleProperty("canicodeMavenRepo").orNull
    repositories {
        if (!offlineMaven.isNullOrBlank()) {
            offlineMaven.split(",").map(String::trim).filter(String::isNotEmpty).forEach { repoPath ->
                maven { url = uri(repoPath) }
            }
        }
        google()
        mavenCentral()
    }
}

rootProject.name = "canicode-mobile-android"
include(":app")
