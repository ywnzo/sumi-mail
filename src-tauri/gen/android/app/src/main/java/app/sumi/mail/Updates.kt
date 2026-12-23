package app.sumi.mail

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

private const val REPO = "ywnzo/sumi-mail"
private val versionPattern = Regex("""(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})""")
private val sha = Regex("sha256:[a-f0-9]{64}")

internal data class Update(val version: String, val size: Long, val hash: String) {
    val name get() = "Sumi-$version-Android-arm64.apk"

    fun matches(pkg: String, name: String?, installed: Set<String>, archive: Set<String>) =
        pkg == "app.sumi.mail" && name == version && installed.isNotEmpty() && installed == archive
}

internal fun nextUpdate(release: JSONObject, installed: String): Update? {
    if (release.optBoolean("draft", true) || release.optBoolean("prerelease", true)) return null
    val tag = release.optString("tag_name")
    if (!tag.startsWith("v")) return null
    val version = tag.drop(1)
    if (!versionPattern.matches(version) || !versionPattern.matches(installed)) return null
    val comparison = version.split('.').zip(installed.split('.'))
        .firstOrNull { (a, b) -> a != b } ?: return null
    if (comparison.first.toInt() <= comparison.second.toInt()) return null
    val assets = release.getJSONArray("assets")
    val asset = (0 until assets.length()).mapNotNull { assets.optJSONObject(it) }
        .singleOrNull { it.optString("name") == "Sumi-$version-Android-arm64.apk" }
        ?: return null
    val size = asset.optLong("size")
    val digest = asset.optString("digest")
    check(asset.optString("state") == "uploaded" && size in 1..64L * 1024 * 1024 && sha.matches(digest))
    return Update(version, size, digest.substringAfter(':'))
}

private fun fetch(address: String, limit: Long, out: OutputStream) {
    var url = URL(address)
    repeat(4) {
        check(
            url.protocol == "https" &&
                url.host in
                    setOf(
                        "api.github.com",
                        "github.com",
                        "release-assets.githubusercontent.com",
                        "objects.githubusercontent.com",
                    ) &&
                url.userInfo == null &&
                url.port in listOf(-1, 443)
        )
        val con = url.openConnection() as HttpsURLConnection
        try {
            con.instanceFollowRedirects = false
            con.connectTimeout = 10000
            con.readTimeout = 20000
            con.useCaches = false
            con.setRequestProperty("User-Agent", "Sumi-Android")
            if (con.responseCode in listOf(301, 302, 303, 307, 308)) {
                url = URL(url, checkNotNull(con.getHeaderField("Location")))
                return@repeat
            }
            check(con.responseCode == 200)
            con.inputStream.use { input ->
                var total = 0L
                val buf = ByteArray(32768)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    check(total <= limit)
                    out.write(buf, 0, n)
                }
            }
            return
        } finally {
            con.disconnect()
        }
    }
    error("Too many redirects")
}

private fun PackageInfo.signers() =
    signingInfo?.apkContentsSigners?.map { it.toCharsString() }?.toSet().orEmpty()

internal class Updates(private val activity: Activity) {
    private val dir = File(activity.cacheDir, "updates")
    private val file = File(dir, "update.apk")
    private val pm = activity.packageManager
    private val installed = pm.getPackageInfo(activity.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
    private var ready: Update? = null

    private fun verified(u: Update): Boolean {
        if (file.length() != u.size) return false
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { stream ->
            val buf = ByteArray(32768)
            while (true) {
                val n = stream.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        if (digest.digest().joinToString("") { "%02x".format(it) } != u.hash) return false
        val info =
            pm.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNING_CERTIFICATES)
                ?: return false
        return info.longVersionCode > installed.longVersionCode &&
            u.matches(
                info.packageName,
                info.versionName,
                installed.signers(),
                info.signers(),
            )
    }

    @Synchronized
    fun prepare(): String {
        val response = ByteArrayOutputStream()
        fetch("https://api.github.com/repos/$REPO/releases/latest", 2_000_000, response)
        val update = nextUpdate(JSONObject(response.toString("UTF-8")), checkNotNull(installed.versionName))
        ready = null
        if (update == null) {
            file.delete()
            return ""
        }
        if (!verified(update)) {
            dir.mkdirs()
            val temp = File.createTempFile("download", ".apk", dir)
            try {
                temp.outputStream().use {
                    fetch("https://github.com/$REPO/releases/download/v${update.version}/${update.name}", update.size, it)
                }
                check(temp.renameTo(file))
                if (!verified(update)) {
                    file.delete()
                    error("Invalid Sumi APK")
                }
            } finally {
                temp.delete()
            }
        }
        ready = update
        return update.version
    }

    @Synchronized
    fun install(version: String): String {
        val update = checkNotNull(ready)
        check(update.version == version && verified(update))
        if (!pm.canRequestPackageInstalls()) {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}")))
            return "permission"
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
        activity.startActivity(Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        return "installer"
    }
}
