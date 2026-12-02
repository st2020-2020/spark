package cloud.stwqy.spark.core.security

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process

internal fun Context.canReadPickedFile(uri: Uri): Boolean {
    // Android can prefix a provider authority with the selected work profile's user ID.
    val provider = uri.authority?.substringAfterLast('@')
    if (uri.scheme != ContentResolver.SCHEME_CONTENT || provider.isNullOrEmpty() || uri.fragment != null ||
        provider.equals("${packageName}.fileprovider", ignoreCase = true)
    ) return false
    return try {
        checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) ==
            PackageManager.PERMISSION_GRANTED
    } catch (_: SecurityException) {
        false
    }
}
