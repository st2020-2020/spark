package cloud.stwqy.spark.feature.workspace

import android.app.Activity
import android.app.Application
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process
import android.webkit.WebChromeClient.FileChooserParams
import androidx.activity.ComponentActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26], application = Application::class)
class WebFileChooserTest {
    @Test fun acceptsBothCsvMimeTypesUsedByDocumentProviders() {
        val csvTypes = listOf("text/csv", "text/comma-separated-values")
        assertEquals(csvTypes, documentMimeTypes(listOf(".csv", "text/csv")))
        assertEquals(csvTypes, documentMimeTypes(listOf("text/comma-separated-values")))
        assertEquals(listOf("application/pdf"), documentMimeTypes(listOf("application/pdf")))
        assertEquals(listOf("*/*"), documentMimeTypes(emptyList()))
    }

    @Test fun anOversizedPickerResultKeepsReadableFilesInOrderForThePageToValidate() {
        val controller = Robolectric.buildActivity(PickerActivity::class.java).create()
        val activity = controller.get()
        val chooser = WebFileChooser(activity)
        controller.start().resume()
        val images = (1..11).map { Uri.parse("content://picker/images/$it") }
        val ownProvider = "${activity.packageName}.fileprovider"
        val selected = listOf(
            Uri.parse("file:///private/image.png"), Uri.parse("content://$ownProvider/staged"),
            Uri.parse("content://0@$ownProvider/staged"), Uri.parse("content://picker/denied"),
            images.first(), Uri.parse("content://picker/revoked"),
        ) + images
        val data = ClipData.newRawUri("picked", selected.first()).apply {
            selected.drop(1).forEach { addItem(ClipData.Item(it)) }
        }
        val callbacks = mutableListOf<List<Uri>?>()
        try {
            chooser.show({ callbacks.add(it?.toList()) }, chooserParams(FileChooserParams.MODE_OPEN_MULTIPLE, "image/png"))
            val requestCode = shadowOf(activity).nextStartedActivityForResult.requestCode
            val result = Intent().apply { clipData = data }
            assertTrue(activity.activityResultRegistry.dispatchResult(requestCode, Activity.RESULT_OK, result))
            assertEquals(listOf(images), callbacks)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test fun cancellingANavigationAndThenTheSystemPickerCompletesEachRequestOnce() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).create()
        val activity = controller.get()
        val chooser = WebFileChooser(activity)
        controller.start().resume()
        val params = chooserParams(FileChooserParams.MODE_OPEN, "text/csv")
        val results = mutableListOf<Array<Uri>?>()
        try {
            chooser.show({ results.add(it) }, params)
            val original = shadowOf(activity).nextStartedActivityForResult.requestCode
            chooser.cancel()
            assertEquals(listOf(null), results)
            val staleFile = Intent().setData(Uri.parse("content://picker/file"))
            assertTrue(activity.activityResultRegistry.dispatchResult(original, Activity.RESULT_OK, staleFile))
            assertEquals(listOf(null), results)

            chooser.show({ results.add(it) }, params)
            val next = shadowOf(activity).nextStartedActivityForResult.requestCode
            assertTrue(activity.activityResultRegistry.dispatchResult(next, Activity.RESULT_CANCELED, null))
            assertEquals(listOf(null, null), results)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    private fun chooserParams(requestedMode: Int, mime: String) = object : FileChooserParams() {
        override fun getMode() = requestedMode
        override fun getAcceptTypes() = arrayOf(mime)
        override fun isCaptureEnabled() = false
        override fun getTitle(): CharSequence? = null
        override fun getFilenameHint(): String? = null
        override fun createIntent() = Intent(Intent.ACTION_OPEN_DOCUMENT)
    }

    class PickerActivity : ComponentActivity() {
        override fun checkUriPermission(uri: Uri, pid: Int, uid: Int, modeFlags: Int): Int {
            if (uri.lastPathSegment == "revoked") throw SecurityException("grant revoked")
            return if (uri.lastPathSegment != "denied" && pid == Process.myPid() && uid == Process.myUid() &&
                modeFlags == Intent.FLAG_GRANT_READ_URI_PERMISSION
            ) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
        }
    }
}
