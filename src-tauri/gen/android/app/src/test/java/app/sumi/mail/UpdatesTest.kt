package app.sumi.mail

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class UpdatesTest {
    private val asset = JSONObject().put("name", "Sumi-0.1.10-Android-arm64.apk")
        .put("state", "uploaded").put("digest", "sha256:" + "a".repeat(64)).put("size", 88)
    private val release = JSONObject().put("tag_name", "v0.1.10").put("draft", false)
        .put("prerelease", false).put("assets", JSONArray().put(asset)
            .put(JSONObject().put("name", "Sumi-0.1.10-Linux-x86_64.tar.gz")))

    @Test fun selectsOnlyNewerStableAndroidReleases() {
        assertEquals("0.1.10", nextUpdate(release, "0.1.9")?.version)
        assertNull(nextUpdate(release, "0.1.10"))
        assertNull(nextUpdate(release, "0.2.0"))
        assertNull(nextUpdate(release.put("prerelease", true), "0.1.9"))
        assertNull(nextUpdate(release.put("prerelease", false).put("draft", true), "0.1.9"))
    }

    @Test fun rejectsInvalidAssets() {
        asset.put("digest", "sha256:abc")
        assertThrows(IllegalStateException::class.java) { nextUpdate(release, "0.1.9") }
        asset.put("name", "Sumi-0.1.9-Android-arm64.apk")
        assertNull(nextUpdate(release, "0.1.9"))
    }

    @Test fun requiresPackageVersionAndInstalledSigner() {
        val update = nextUpdate(release, "0.1.9")!!
        val key = setOf("installed")
        assertTrue(update.matches("app.sumi.mail", "0.1.10", key, key))
        assertFalse(update.matches("other", "0.1.10", key, key))
        assertFalse(update.matches("app.sumi.mail", "0.1.11", key, key))
        assertFalse(update.matches("app.sumi.mail", "0.1.10", key, setOf("other")))
        assertFalse(update.matches("app.sumi.mail", "0.1.10", emptySet(), emptySet()))
    }
}
