package cloud.stwqy.spark.core.security

import android.app.Application
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class PickedFilesTest {
    @Test fun onlyExternalContentWithACurrentReadGrantCanBeCopied() {
        var granted = true
        val context = object : ContextWrapper(RuntimeEnvironment.getApplication()) {
            override fun checkUriPermission(uri: Uri, pid: Int, uid: Int, modeFlags: Int): Int =
                if (granted && pid == Process.myPid() && uid == Process.myUid() &&
                    modeFlags == Intent.FLAG_GRANT_READ_URI_PERMISSION
                ) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
        }
        val picked = Uri.parse("content://photos.example/item/7")
        assertTrue(context.canReadPickedFile(picked))
        assertTrue(context.canReadPickedFile(Uri.parse("content://10@photos.example/item/7")))
        assertFalse(context.canReadPickedFile(Uri.parse("file:///tmp/image.png")))
        assertFalse(context.canReadPickedFile(Uri.parse("content:///missing-provider")))
        assertFalse(context.canReadPickedFile(Uri.parse("content://photos.example/item/7#fragment")))
        assertFalse(context.canReadPickedFile(Uri.parse("content://${context.packageName}.fileprovider/private")))
        assertFalse(context.canReadPickedFile(Uri.parse("content://0@${context.packageName}.fileprovider/private")))
        granted = false
        assertFalse(context.canReadPickedFile(picked))
    }
}
