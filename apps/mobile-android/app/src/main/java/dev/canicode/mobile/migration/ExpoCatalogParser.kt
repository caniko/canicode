package dev.canicode.mobile.migration

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

data class MigratedEnvironment(
    val environmentId: String,
    val label: String,
    val enabled: Boolean,
    val primaryConnectionId: String?,
    val metadataJson: String,
)

data class MigratedRoute(
    val connectionId: String,
    val environmentId: String,
    val targetTag: String,
    val httpBaseUrl: String?,
    val wsBaseUrl: String?,
    val networkHint: String?,
    val learned: Boolean,
    val rawCredentialJson: String?,
) {
    override fun toString(): String =
        "MigratedRoute(connectionId=$connectionId, environmentId=$environmentId, targetTag=$targetTag, hasCredential=${rawCredentialJson != null})"
}

data class MigratedRemoteDpopToken(
    val environmentId: String,
    val accountId: String?,
    val label: String,
    val endpointJson: String,
    val dpopThumbprint: String,
    val expiresAtMs: Long,
    val rawAccessToken: String,
) {
    override fun toString(): String =
        "MigratedRemoteDpopToken(environmentId=$environmentId, thumbprint=$dpopThumbprint, expiresAtMs=$expiresAtMs)"
}

data class ParsedConnectionCatalog(
    val source: CatalogSource,
    val environments: List<MigratedEnvironment>,
    val routes: List<MigratedRoute>,
    val remoteDpopTokens: List<MigratedRemoteDpopToken>,
)

enum class CatalogSource(val wireValue: String) {
    NONE("none"),
    CATALOG_V1("connection-catalog.v1"),
    LEGACY_CONNECTIONS("legacy-connections"),
}

/**
 * Parses `t3code.connection-catalog.v1` (matching `packages/client-runtime/src/platform/storageDocument.ts`)
 * and falls back to `t3code.connections` (matching `apps/mobile/src/connection/migration.ts`).
 */
object ExpoCatalogParser {
    const val KEY_CATALOG_V1 = "t3code.connection-catalog.v1"
    const val KEY_LEGACY_CONNECTIONS = "t3code.connections"
    const val KEY_DPOP_PROOF_KEY = "t3code.cloud.dpop-proof-key"
    const val KEY_DEVICE_ID = "t3code.agent-awareness.device-id"

    fun parseV1(rawJson: String): ParsedConnectionCatalog {
        val root = try {
            JSONObject(rawJson)
        } catch (_: JSONException) {
            throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Malformed connection catalog JSON")
        }
        if (root.optInt("schemaVersion", -1) != 1) {
            throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Unsupported connection catalog schemaVersion")
        }
        val targets = root.optJSONArray("targets")
            ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Missing targets array in connection catalog")
        val profiles = root.optJSONArray("profiles")
            ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Missing profiles array in connection catalog")
        val credentials = root.optJSONArray("credentials")
            ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Missing credentials array in connection catalog")
        val remoteDpopTokens = root.optJSONArray("remoteDpopTokens")
            ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Missing remoteDpopTokens array in connection catalog")
        val disabledSet = buildSet {
            val disabled = root.optJSONArray("disabledEnvironmentIds") ?: JSONArray()
            for (i in 0 until disabled.length()) {
                val id = disabled.optString(i, "").trim()
                if (id.isNotEmpty()) add(id)
            }
        }

        val profileByConnId = LinkedHashMap<String, JSONObject>()
        for (i in 0 until profiles.length()) {
            val profile = profiles.optJSONObject(i)
                ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Invalid profile entry in catalog")
            val connId = profile.optString("connectionId", "").trim()
            if (connId.isEmpty()) {
                throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Profile missing connectionId")
            }
            profileByConnId[connId] = profile
        }

        val credByConnId = LinkedHashMap<String, String>()
        for (i in 0 until credentials.length()) {
            val item = credentials.optJSONObject(i)
                ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Invalid credential entry in catalog")
            val connId = item.optString("connectionId", "").trim()
            val credObj = item.optJSONObject("credential")
                ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Credential entry missing credential object")
            if (connId.isEmpty()) {
                throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Credential entry missing connectionId")
            }
            credByConnId[connId] = credObj.toString()
        }

        val envMap = LinkedHashMap<String, MigratedEnvironment>()
        val routes = mutableListOf<MigratedRoute>()

        for (i in 0 until targets.length()) {
            val target = targets.optJSONObject(i)
                ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Invalid target entry in catalog")
            val tag = target.optString("_tag", "").trim()
            val envId = target.optString("environmentId", "").trim()
            val label = target.optString("label", "").trim().ifEmpty { envId }
            if (tag.isEmpty() || envId.isEmpty()) {
                throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Target missing _tag or environmentId")
            }

            val connId = when (tag) {
                "BearerConnectionTarget", "SshConnectionTarget" -> {
                    val explicit = target.optString("connectionId", "").trim()
                    if (explicit.isEmpty()) {
                        throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Target missing connectionId")
                    }
                    explicit
                }
                "RelayConnectionTarget" -> "relay:$envId"
                "PrimaryConnectionTarget" -> "primary:$envId"
                else -> "$tag:$envId"
            }

            val profile = profileByConnId[connId]
            val httpBaseUrl = profile?.optString("httpBaseUrl", "")?.takeIf { it.isNotBlank() }
            val wsBaseUrl = profile?.optString("wsBaseUrl", "")?.takeIf { it.isNotBlank() }
            val networkHint = profile?.optString("network", "")?.takeIf { it.isNotBlank() }
            val learned = profile?.optBoolean("learned", false) == true
            val rawCred = credByConnId[connId]

            routes.add(
                MigratedRoute(
                    connectionId = connId,
                    environmentId = envId,
                    targetTag = tag,
                    httpBaseUrl = httpBaseUrl,
                    wsBaseUrl = wsBaseUrl,
                    networkHint = networkHint,
                    learned = learned,
                    rawCredentialJson = rawCred,
                ),
            )

            if (envId !in envMap) {
                val meta = JSONObject()
                    .put("targetTag", tag)
                    .put("disabled", envId in disabledSet)
                envMap[envId] = MigratedEnvironment(
                    environmentId = envId,
                    label = label,
                    enabled = envId !in disabledSet,
                    primaryConnectionId = connId,
                    metadataJson = meta.toString(),
                )
            }
        }

        val parsedTokens = mutableListOf<MigratedRemoteDpopToken>()
        for (i in 0 until remoteDpopTokens.length()) {
            val tok = remoteDpopTokens.optJSONObject(i)
                ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Invalid remoteDpopToken entry")
            val envId = tok.optString("environmentId", "").trim()
            val label = tok.optString("label", "").trim()
            val endpoint = tok.opt("endpoint")
            val accessToken = tok.optString("accessToken", "")
            val expiresAt = tok.optLong("expiresAtEpochMs", -1L)
            val thumbprint = tok.optString("dpopThumbprint", "").trim()
            if (envId.isEmpty() || endpoint == null || accessToken.isBlank() || expiresAt <= 0L || thumbprint.isEmpty()) {
                throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Incomplete remoteDpopToken entry")
            }
            parsedTokens.add(
                MigratedRemoteDpopToken(
                    environmentId = envId,
                    accountId = tok.optString("accountId", "").takeIf { it.isNotBlank() },
                    label = label.ifEmpty { envId },
                    endpointJson = endpoint.toString(),
                    dpopThumbprint = thumbprint,
                    expiresAtMs = expiresAt,
                    rawAccessToken = accessToken,
                ),
            )
        }

        return ParsedConnectionCatalog(
            source = CatalogSource.CATALOG_V1,
            environments = envMap.values.toList(),
            routes = routes,
            remoteDpopTokens = parsedTokens,
        )
    }

    fun parseLegacyConnections(rawJson: String): ParsedConnectionCatalog {
        val root = try {
            JSONObject(rawJson)
        } catch (_: JSONException) {
            throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Malformed legacy connections JSON")
        }
        val connections = root.optJSONArray("connections") ?: JSONArray()
        val envMap = LinkedHashMap<String, MigratedEnvironment>()
        val routes = mutableListOf<MigratedRoute>()

        for (i in 0 until connections.length()) {
            val item = connections.optJSONObject(i)
                ?: throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Invalid legacy connection entry")
            val envId = item.optString("environmentId", "").trim()
            val label = item.optString("environmentLabel", "").trim().ifEmpty { envId }
            val httpBaseUrl = item.optString("httpBaseUrl", "").trim()
            val wsBaseUrl = item.optString("wsBaseUrl", "").trim()
            val authMethod = item.optString("authenticationMethod", "").trim()
            val relayManaged = item.optBoolean("relayManaged", false) || authMethod == "dpop"
            val bearerToken = if (item.isNull("bearerToken")) null else item.optString("bearerToken", "").trim()

            if (envId.isEmpty()) {
                throw MigrationException(MigrationErrorCode.CATALOG_INVALID, "Legacy connection missing environmentId")
            }

            if (relayManaged) {
                val connId = "relay:$envId"
                routes.add(
                    MigratedRoute(
                        connectionId = connId,
                        environmentId = envId,
                        targetTag = "RelayConnectionTarget",
                        httpBaseUrl = httpBaseUrl.takeIf { it.isNotEmpty() },
                        wsBaseUrl = wsBaseUrl.takeIf { it.isNotEmpty() },
                        networkHint = null,
                        learned = false,
                        rawCredentialJson = null,
                    ),
                )
                envMap[envId] = MigratedEnvironment(
                    environmentId = envId,
                    label = label,
                    enabled = true,
                    primaryConnectionId = connId,
                    metadataJson = JSONObject().put("migratedFromLegacy", true).toString(),
                )
            } else if (!bearerToken.isNullOrEmpty()) {
                val connId = "bearer:$envId"
                val credJson = JSONObject()
                    .put("_tag", "BearerConnectionCredential")
                    .put("token", bearerToken)
                    .toString()
                routes.add(
                    MigratedRoute(
                        connectionId = connId,
                        environmentId = envId,
                        targetTag = "BearerConnectionTarget",
                        httpBaseUrl = httpBaseUrl.takeIf { it.isNotEmpty() },
                        wsBaseUrl = wsBaseUrl.takeIf { it.isNotEmpty() },
                        networkHint = null,
                        learned = false,
                        rawCredentialJson = credJson,
                    ),
                )
                envMap[envId] = MigratedEnvironment(
                    environmentId = envId,
                    label = label,
                    enabled = true,
                    primaryConnectionId = connId,
                    metadataJson = JSONObject().put("migratedFromLegacy", true).toString(),
                )
            }
        }

        return ParsedConnectionCatalog(
            source = CatalogSource.LEGACY_CONNECTIONS,
            environments = envMap.values.toList(),
            routes = routes,
            remoteDpopTokens = emptyList(),
        )
    }
}
