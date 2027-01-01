package dev.canicode.mobile.migration

import android.os.Build
import java.io.File
import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.MessageDigest

object PathSecurity {
    private val EXPO_SHARE_CACHE_PATTERN = Regex("^expo-sharing/[0-9a-fA-F-]{36}/[^/\\\\]+$")

    fun isSymbolicLink(file: File): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                if (Files.isSymbolicLink(file.toPath())) return true
            } catch (_: Throwable) {
                // Fall through to canonical comparison.
            }
        }
        val parent = file.parentFile ?: return false
        val canonicalParent = try {
            parent.canonicalFile
        } catch (_: Exception) {
            return true
        }
        val expected = File(canonicalParent, file.name)
        val actual = try {
            file.canonicalFile
        } catch (_: Exception) {
            return true
        }
        return normalizeAndroidDataPath(actual.path) != normalizeAndroidDataPath(expected.path)
    }

    internal fun children(dir: File): Array<File> =
        dir.listFiles() ?: throw MigrationException(MigrationErrorCode.COMMIT_FAILED, "Cannot enumerate storage directory")

    internal fun removeStagingTree(path: File) {
        // File.walk/deleteRecursively follow directory links, including links back into Expo.
        val link = isSymbolicLink(path)
        if (!link && !path.exists()) return
        if (!link && path.isDirectory) children(path).forEach(::removeStagingTree)
        if (!path.delete()) throw MigrationException(MigrationErrorCode.COMMIT_FAILED, "Cannot remove staging entry")
    }

    fun requireValidFlatFileName(name: String): String {
        if (name.isEmpty() || name == "." || name == ".." ||
            '/' in name || '\\' in name || '\u0000' in name ||
            name.any { it.isISOControl() }
        ) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Invalid flat file name")
        }
        return name
    }

    fun requireContainedRegularFile(rootDir: File, candidate: File): File {
        if (isSymbolicLink(rootDir)) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Root directory cannot be a symlink")
        }
        if (isSymbolicLink(candidate)) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Symlink rejected in migrated storage")
        }
        val canonicalRoot = rootDir.canonicalFile
        val canonicalCandidate = candidate.canonicalFile
        val rootPath = normalizeAndroidDataPath(canonicalRoot.path).trimEnd(File.separatorChar) + File.separatorChar
        val candPath = normalizeAndroidDataPath(canonicalCandidate.path)
        if (!candPath.startsWith(rootPath) || candPath.length <= rootPath.length) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "File escapes root directory")
        }
        if (!canonicalCandidate.isFile) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Expected regular file under root")
        }
        return canonicalCandidate
    }

    fun requireContainedDirectory(parentDir: File, childDir: File): File {
        if (isSymbolicLink(parentDir) || isSymbolicLink(childDir)) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Symlink directory rejected")
        }
        val canonicalParent = parentDir.canonicalFile
        val canonicalChild = childDir.canonicalFile
        val parentPath = normalizeAndroidDataPath(canonicalParent.path).trimEnd(File.separatorChar) + File.separatorChar
        val childPath = normalizeAndroidDataPath(canonicalChild.path)
        if (!childPath.startsWith(parentPath) || childPath.length <= parentPath.length) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Directory escapes app root")
        }
        return canonicalChild
    }

    data class ResolvedOwnedAttachment(
        val fileName: String,
        val sourceFile: File,
        val fromShareCache: Boolean,
    )

    /**
     * Validates an Expo attachment `fileUri` strictly against owned directories:
     * - `<filesDir>/t3-composer-attachments/<flatFileName>`
     * - (optional, incoming shares) `<cacheDir>/expo-sharing/<uuid>/<flatFileName>`
     * Rejects `..`, percent-encoded traversal/separators, non-`file:` URIs, symlinks, and external paths.
     */
    fun resolveOwnedAttachmentUri(
        uriString: String,
        filesDir: File,
        cacheDir: File?,
        allowShareCache: Boolean = false,
    ): ResolvedOwnedAttachment {
        if (uriString.isBlank() || '\u0000' in uriString || uriString.any { it.isISOControl() }) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Malformed attachment URI")
        }
        val parsed = try {
            URI(uriString)
        } catch (_: Exception) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Unparseable attachment URI")
        }
        if (parsed.scheme != "file" || !parsed.host.isNullOrEmpty() || parsed.query != null || parsed.fragment != null) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Attachment URI must be a local file URI")
        }
        val rawPath = parsed.rawPath
            ?: throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Attachment URI missing path")
        val lowerRaw = rawPath.lowercase()
        if ("%2f" in lowerRaw || "%5c" in lowerRaw || "%00" in lowerRaw) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Encoded separator or NUL rejected in attachment URI")
        }
        if (rawPath.split('/').any { seg ->
                val l = seg.lowercase()
                l == ".." || l == "." || l == "%2e%2e" || l == ".%2e" || l == "%2e." || l == "%2e"
            }
        ) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Path traversal sequence rejected in attachment URI")
        }
        val decodedPath = try {
            URLDecoder.decode(rawPath.replace("+", "%2B"), StandardCharsets.UTF_8.name())
        } catch (_: Exception) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Invalid percent encoding in attachment URI")
        }
        if ('\\' in decodedPath || '\u0000' in decodedPath || decodedPath.split('/').any { it == ".." || it == "." }) {
            throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Normalized traversal rejected in attachment URI")
        }

        val normalizedPath = normalizeAndroidDataPath(decodedPath)
        val canonicalFiles = filesDir.canonicalFile
        val attachmentsRoot = File(canonicalFiles, ExpoFileImporters.COMPOSER_ATTACHMENTS_DIR)
        val normalizedAttachmentsPrefix = normalizeAndroidDataPath(attachmentsRoot.path).trimEnd('/') + "/"

        if (normalizedPath.startsWith(normalizedAttachmentsPrefix)) {
            val relative = normalizedPath.removePrefix(normalizedAttachmentsPrefix)
            val safeName = requireValidFlatFileName(relative)
            val candidate = File(attachmentsRoot, safeName)
            if (candidate.exists()) {
                val verified = requireContainedRegularFile(attachmentsRoot, candidate)
                return ResolvedOwnedAttachment(safeName, verified, fromShareCache = false)
            }
            throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Referenced attachment file does not exist")
        }

        if (allowShareCache && cacheDir != null) {
            val canonicalCache = cacheDir.canonicalFile
            val normalizedCachePrefix = normalizeAndroidDataPath(canonicalCache.path).trimEnd('/') + "/"
            if (normalizedPath.startsWith(normalizedCachePrefix)) {
                val relative = normalizedPath.removePrefix(normalizedCachePrefix)
                if (EXPO_SHARE_CACHE_PATTERN.matches(relative)) {
                    val candidate = File(canonicalCache, relative)
                    if (candidate.exists()) {
                        val sharing = requireContainedDirectory(canonicalCache, File(canonicalCache, "expo-sharing"))
                        val container = requireContainedDirectory(sharing, requireNotNull(candidate.parentFile))
                        val verified = requireContainedRegularFile(container, candidate)
                        val flatName = requireValidFlatFileName(verified.name)
                        return ResolvedOwnedAttachment("share-${verified.parentFile?.name}-$flatName", verified, fromShareCache = true)
                    }
                    throw MigrationException(MigrationErrorCode.ATTACHMENT_MISSING_OR_CORRUPT, "Referenced share cache attachment does not exist")
                }
            }
        }

        throw MigrationException(MigrationErrorCode.PATH_ESCAPE_REJECTED, "Attachment URI points outside owned attachment storage")
    }

    fun normalizeAndroidDataPath(path: String): String =
        if (path.startsWith("/data/user/0/")) "/data/data/" + path.removePrefix("/data/user/0/") else path

    fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
