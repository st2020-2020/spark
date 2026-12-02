package cloud.stwqy.spark.feature.workspace

import android.content.res.AssetManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import cloud.stwqy.spark.BuildConfig
import cloud.stwqy.spark.core.config.isUuid
import java.io.IOException
import java.net.URI
import java.net.URISyntaxException

/** Serves the preview's compiled UI under its real HTTPS origin; API and user files stay on the network. */
internal object BundledWorkspace {
    private val authority = URI(BuildConfig.SPARK_ORIGIN).rawAuthority
    private val routes = setOf("", "/", "/inbox", "/login", "/register", "/reset-password", "/desktop/pair",
        "/extension/pair", "/collections", "/projects", "/unclassified", "/unclassified/triage", "/trash", "/settings", "/admin")
    private const val prefix = "/_spark_apk/"
    private val publicFiles = setOf("spark.svg", "manifest.webmanifest", "icon-192.png", "icon-512.png", "maskable-512.png", "apple-touch-icon.png")
    private val chunk = Regex("""assets/[a-zA-Z0-9_-]+\.(js|css|woff2?|svg|png)""")
    private val types = mapOf("html" to "text/html", "js" to "text/javascript", "css" to "text/css",
        "svg" to "image/svg+xml", "webmanifest" to "application/manifest+json", "png" to "image/png", "woff" to "font/woff", "woff2" to "font/woff2")
    private val headers = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff",
        "X-Frame-Options" to "DENY", "Referrer-Policy" to "strict-origin-when-cross-origin")
    private val documentHeaders = headers + ("Content-Security-Policy" to ("default-src 'self'; script-src 'self'; " +
        "style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; connect-src 'self' https: blob:; " +
        "font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"))

    internal fun resource(url: String, method: String, mainFrame: Boolean): String? {
        if (method != "GET") return null
        val uri = try { URI(url) } catch (_: URISyntaxException) { return null }
        if (!uri.scheme.equals("https", true) || !authority.equals(uri.rawAuthority, true)) return null
        val path = uri.rawPath ?: return null
        if (path.startsWith(prefix)) {
            val file = path.removePrefix(prefix)
            return file.takeIf { it in publicFiles || chunk.matches(it) }
        }
        if (!mainFrame) return null
        val route = path.removeSuffix("/")
        val id = route.substringAfterLast('/')
        return "index.html".takeIf { path in routes || (route.isNotEmpty() && (route in routes ||
            (route.substringBeforeLast('/') in setOf("/projects", "/collections") && isUuid(id)))) }
    }

    fun response(assets: AssetManager, request: WebResourceRequest): WebResourceResponse? {
        val file = resource(request.url.toString(), request.method, request.isForMainFrame) ?: return null
        val stream = try { assets.open("workspace/" + file, AssetManager.ACCESS_STREAMING) } catch (_: IOException) {
            // Do not silently mix a missing chunk with another version of the live site.
            return WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", headers, null)
        }
        val ext = file.substringAfterLast('.')
        return WebResourceResponse(types.getValue(ext), if (ext in setOf("png", "woff", "woff2")) null else "UTF-8",
            200, "OK", if (file == "index.html") documentHeaders else headers, stream)
    }
}
