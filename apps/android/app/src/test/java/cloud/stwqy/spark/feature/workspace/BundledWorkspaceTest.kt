package cloud.stwqy.spark.feature.workspace

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BundledWorkspaceTest {
    private val origin = "https://spark.stwqy.cloud"
    private val id = "00000000-1111-4222-8333-444444444444"

    @Test fun sameOriginNavigationLoadsTheBundledPageAndChunks() {
        for (route in listOf("/", "/login?next=%2Finbox", "/reset-password?token=example", "/collections/" + id, "/projects/" + id + "/")) {
            assertEquals(route, "index.html", BundledWorkspace.resource(origin + route, "GET", true))
        }
        for (file in listOf("assets/index-R32t_a.js", "assets/index-H_2.css", "spark.svg", "manifest.webmanifest", "icon-512.png")) {
            assertEquals(file, file, BundledWorkspace.resource(origin + "/_spark_apk/" + file, "GET", false))
        }
    }

    @Test fun authUploadsApiAndForeignRequestsNeverBecomeTheBundledDocument() {
        for (url in listOf(origin + "/api/v1/auth/me", origin + "/api/v1/collections", origin + "/uploads/file.png",
            origin + "/mobile/local-drafts", origin + "/unknown", origin + "/projects/not-an-id",
            origin + "/_spark_apk/assets/../index.html", origin + "/_spark_apk/%2e%2e/index.html",
            origin + "/_spark_apk/assets/x%2fy.js", origin + "/_spark_apk/not-from-the-bundle.js",
            "https://example.org/login", "https://spark.stwqy.cloud:444/login", "https://user@spark.stwqy.cloud/inbox", "http://spark.stwqy.cloud/inbox")) {
            assertNull(url, BundledWorkspace.resource(url, "GET", true))
        }
        assertNull(BundledWorkspace.resource(origin + "/login", "GET", false))
        assertNull(BundledWorkspace.resource(origin + "/login", "POST", true))
        assertNull(BundledWorkspace.resource(origin + "/_spark_apk/assets/app.js", "POST", false))
    }
}
