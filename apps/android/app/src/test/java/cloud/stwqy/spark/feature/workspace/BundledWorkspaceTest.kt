package cloud.stwqy.spark.feature.workspace

import android.app.Application
import android.net.Uri
import android.webkit.WebResourceRequest
import cloud.stwqy.spark.BuildConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26], application = Application::class)
class BundledWorkspaceTest {
    private val origin = BuildConfig.SPARK_ORIGIN
    private val id = "00000000-1111-4222-8333-444444444444"

    @Test fun sameOriginNavigationLoadsTheBundledPageAndChunks() {
        for (route in listOf("/", "/login?next=%2Finbox", "/reset-password?token=example", "/collections/" + id, "/projects/" + id + "/")) {
            assertEquals(route, "index.html", BundledWorkspace.resource(origin + route, "GET", true))
        }
        for (file in listOf("assets/index-R32t_a.js", "assets/index-H_2.css", "spark.svg", "manifest.webmanifest", "icon-512.png")) {
            assertEquals(file, file, BundledWorkspace.resource(origin + "/_spark_apk/" + file, "GET", false))
        }
    }

    @Test fun webViewCanReadEveryBundledFontAsBinaryWoff2() {
        if (!BuildConfig.BUNDLED_WORKSPACE) return
        val assets = RuntimeEnvironment.getApplication().assets
        val fonts = assets.list("workspace/assets").orEmpty().filter { it.endsWith(".woff2") }
        assertTrue("Missing offline fonts", fonts.isNotEmpty())
        for (font in fonts) {
            val request = object : WebResourceRequest {
                override fun getUrl(): Uri = Uri.parse("$origin/_spark_apk/assets/$font")
                override fun getMethod() = "GET"
                override fun isForMainFrame() = false
                override fun isRedirect() = false
                override fun hasGesture() = false
                override fun getRequestHeaders() = emptyMap<String, String>()
            }
            val response = requireNotNull(BundledWorkspace.response(assets, request)) { font }
            assertEquals(font, 200, response.statusCode)
            assertEquals(font, "font/woff2", response.mimeType)
            assertNull(font, response.encoding)
            response.data.use { assertEquals(font, "wOF2", String(it.readNBytes(4), Charsets.US_ASCII)) }
        }
    }

    @Test fun authUploadsApiAndForeignRequestsNeverBecomeTheBundledDocument() {
        for (url in listOf(origin + "/api/v1/auth/me", origin + "/api/v1/collections", origin + "/uploads/file.png",
            origin + "/mobile/local-drafts", origin + "/unknown", origin + "/projects/not-an-id",
            origin + "/_spark_apk/assets/../index.html", origin + "/_spark_apk/%2e%2e/index.html",
            origin + "/_spark_apk/assets/../font.woff2", origin + "/_spark_apk/assets/%2e%2e%2ffont.woff2",
            origin + "/_spark_apk/assets/x%2fy.js", origin + "/_spark_apk/not-from-the-bundle.js",
            "https://example.org/login", "https://spark.stwqy.cloud:444/login", "https://user@spark.stwqy.cloud/inbox", "http://spark.stwqy.cloud/inbox")) {
            assertNull(url, BundledWorkspace.resource(url, "GET", true))
        }
        assertNull(BundledWorkspace.resource(origin + "/login", "GET", false))
        assertNull(BundledWorkspace.resource(origin + "/login", "POST", true))
        assertNull(BundledWorkspace.resource(origin + "/_spark_apk/assets/app.js", "POST", false))
    }
}
