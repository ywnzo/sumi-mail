package app.sumi.mail

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.util.Locale

@InvokeArg
class AttachmentRequest {
    lateinit var path: String
}

@InvokeArg
class NotificationRequest {
    lateinit var title: String
    lateinit var body: String
}

@InvokeArg
class BackgroundSyncRequest {
    var active: Boolean = false
}

@InvokeArg
class UpdateRequest {
    lateinit var version: String
}

@TauriPlugin
class AndroidServices(private val activity: Activity) : Plugin(activity) {
    private val updates by lazy { Updates(activity) }

    @Command
    fun checkUpdate(invoke: Invoke) {
        kotlin.concurrent.thread {
            try {
                invoke.resolveObject(updates.prepare())
            } catch (_: Exception) {
                invoke.reject("Update unavailable")
            }
        }
    }

    @Command
    fun installUpdate(invoke: Invoke) {
        val version = invoke.parseArgs(UpdateRequest::class.java).version
        kotlin.concurrent.thread {
            try {
                invoke.resolveObject(updates.install(version))
            } catch (_: Exception) {
                invoke.reject("Could not verify or install update")
            }
        }
    }

    private fun attachment(invoke: Invoke): File {
        val path = invoke.parseArgs(AttachmentRequest::class.java).path
        val root = File(activity.cacheDir, "opened-attachments").canonicalFile
        val file = File(path).canonicalFile
        require(file.isFile && file.parentFile?.parentFile == root)
        return file
    }

    private fun mimeType(file: File): String =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase(Locale.ROOT))
            ?: "application/octet-stream"

    @Command
    fun openAttachment(invoke: Invoke) {
        try {
            val file = attachment(invoke)
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, mimeType(file))
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            activity.startActivity(intent)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("No compatible app could open this attachment.")
        }
    }

    @Command
    fun saveAttachment(invoke: Invoke) {
        try {
            val file = attachment(invoke)
            val resolver = activity.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, file.name)
                put(MediaStore.Downloads.MIME_TYPE, mimeType(file))
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = requireNotNull(resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
            try {
                requireNotNull(resolver.openOutputStream(uri)).use { output ->
                    file.inputStream().use { input -> input.copyTo(output) }
                }
                val complete = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                check(resolver.update(uri, complete, null, null) == 1)
            } catch (error: Exception) {
                resolver.delete(uri, null, null)
                throw error
            }
            val filename = resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)
                ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
            invoke.resolveObject(filename ?: file.name)
        } catch (_: Exception) {
            invoke.reject("Couldn’t save the attachment to Downloads.")
        }
    }

    @Command
    fun background(invoke: Invoke) {
        activity.runOnUiThread {
            activity.moveTaskToBack(true)
            invoke.resolve()
        }
    }

    @Command
    fun requestNotifications(invoke: Invoke) {
        activity.runOnUiThread {
            val manager = activity.getSystemService(NotificationManager::class.java)
            if (manager.areNotificationsEnabled()) {
                invoke.resolve()
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                (activity as MainActivity).requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) { granted ->
                    if (granted == true) invoke.resolve() else invoke.reject("Notification permission was declined.")
                }
            } else {
                invoke.reject("Allow notifications in Android settings.")
            }
        }
    }

    @Command
    fun backgroundSync(invoke: Invoke) {
        try {
            val active = invoke.parseArgs(BackgroundSyncRequest::class.java).active
            val context = activity.applicationContext
            val intent = Intent(context, SyncService::class.java)
            if (active) context.startForegroundService(intent) else context.stopService(intent)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Couldn’t change background sync.")
        }
    }

    @Command
    fun notify(invoke: Invoke) {
        try {
            val input = invoke.parseArgs(NotificationRequest::class.java)
            val manager = activity.getSystemService(NotificationManager::class.java)
            check(manager.areNotificationsEnabled())
            val channel = "new-mail"
            manager.createNotificationChannel(NotificationChannel(channel, "New mail", NotificationManager.IMPORTANCE_DEFAULT))
            val intent = Intent(activity, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            val launch = PendingIntent.getActivity(activity, 0, intent, PendingIntent.FLAG_IMMUTABLE)
            val notification = Notification.Builder(activity, channel)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(input.title)
                .setContentText(input.body)
                .setContentIntent(launch)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setAutoCancel(true)
                .build()
            manager.notify(1, notification)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Couldn’t post a notification.")
        }
    }
}
