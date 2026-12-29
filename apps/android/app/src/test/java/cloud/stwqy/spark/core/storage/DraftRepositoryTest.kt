package cloud.stwqy.spark.core.storage

import android.app.Application
import androidx.room.Room
import cloud.stwqy.spark.core.auth.SessionScope
import cloud.stwqy.spark.core.auth.SessionSnapshot
import cloud.stwqy.spark.core.auth.VerifiedAccount
import cloud.stwqy.spark.core.network.InvalidCollectionPayload
import cloud.stwqy.spark.core.network.Project
import cloud.stwqy.spark.core.network.Tag
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import java.io.File
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class DraftRepositoryTest {
    private lateinit var database: SparkDatabase
    private lateinit var repository: DraftRepository
    private val a = account(1)
    private val b = account(2)
    private val draftId = id(3)

    @Before fun openDatabase() {
        database = Room.inMemoryDatabaseBuilder(RuntimeEnvironment.getApplication(), SparkDatabase::class.java).build()
        repository = DraftRepository(database)
    }

    @After fun closeDatabase() = database.close()

    @Test fun verifiedEditingAndQueuedDraftsFollowTheAccountAcrossCookies(): Unit = runBlocking {
        repository.observeSession(a.snapshot)
        val pending = repository.create(a.snapshot, id(4), DraftContent("同一会话的离线草稿"))
        assertEquals(a.snapshot.provisionalScope, pending.scope)
        val other = repository.create(a.snapshot, id(5), DraftContent("等待发送"))
        val queued = repository.queue(a.snapshot, other.id, other.revision)
        activate(a)
        val draft = repository.create(a.snapshot, draftId, DraftContent("账号 A 的笔记"))
        assertEquals(a.scope, draft.scope)
        assertEquals(setOf(draft.id, pending.id, queued.id), repository.list(a.snapshot).map { it.id }.toSet())

        activate(b)
        assertTrue(repository.list(b.snapshot).isEmpty())
        assertNull(repository.read(b.snapshot, draft.id))
        assertNull(repository.read(b.snapshot, pending.id))
        assertNull(repository.read(a.snapshot, draft.id))
        expect<DraftChanged> { repository.edit(b.snapshot, draft.id, draft.revision, DraftContent("异号修改")) }
        expect<DraftChanged> { repository.delete(b.snapshot, draft.id, draft.revision) }
        expect<DraftAccountChanged> { repository.prepareSubmission(a, draft.id, draft.revision) }
        expect<DraftChanged> { repository.create(b.snapshot, draft.id, DraftContent("异号同 ID")) }
        assertFalse(repository.rememberVerified(a))

        repository.observeSession(SessionSnapshot.Guest)
        assertTrue(repository.list(SessionSnapshot.Guest).isEmpty())
        val renewed = account(1, cookie = 6)
        repository.observeSession(renewed.snapshot)
        assertTrue(repository.list(renewed.snapshot).isEmpty())
        assertTrue(repository.rememberVerified(renewed))
        assertEquals(draft, repository.read(renewed.snapshot, draft.id))
        assertEquals(pending.copy(scope = a.scope), repository.read(renewed.snapshot, pending.id))
        assertEquals(listOf(queued.copy(scope = a.scope)), repository.queued(renewed, "", 10))
    }

    @Test fun shareArrivingBeforeSwitchIsSavedToTheOriginalProvisionalScope(): Unit = runBlocking {
        activate(b)
        repository.saveSharedInput(draftId, a.snapshot.provisionalScope, "切换前收到的分享", emptyList())
        assertNull(repository.read(b.snapshot, draftId))
        repository.observeSession(a.snapshot)
        assertEquals(a.snapshot.provisionalScope, repository.read(a.snapshot, draftId)?.scope)
        assertTrue(repository.rememberVerified(a))
        assertEquals(a.scope, repository.read(a.snapshot, draftId)?.scope)
    }

    @Test fun verificationDuringShareImportPreservesEditsAndBindsLateInserts(): Unit = runBlocking {
        repository.observeSession(a.snapshot)
        val captured = a.snapshot.provisionalScope
        val pending = DraftAssetEntity(id(4), draftId, "$draftId/${id(4)}", "图片-1", "", 0, 0, id(5),
            uploadState = AssetUploadState.IMPORTING)
        val original = repository.saveSharedInput(draftId, captured, "初稿", listOf(pending))
        assertTrue(repository.rememberVerified(a))

        val edited = repository.edit(a.snapshot, draftId, original.revision, DraftContent("读取中修改的正文"))
        val imported = pending.copy(id = id(6), localPath = "$draftId/${id(6)}", filename = "图片-1.png",
            mimeType = "image/png", sizeBytes = 8, uploadState = AssetUploadState.LOCAL)
        repository.finishSharedImage(a.snapshot, draftId, pending.id, imported, null)
        assertEquals(edited, repository.read(a.snapshot, draftId))
        assertEquals(a.scope, edited.scope)
        assertEquals(listOf(imported), repository.readAssets(a.snapshot, draftId))
        assertEquals(edited, repository.saveSharedInput(draftId, captured, "重放分享", listOf(pending)))

        val late = repository.saveSharedInput(id(7), captured, "晚于验号写入", emptyList())
        assertEquals(a.scope, late.scope)
        activate(b)
        assertTrue(repository.readAssets(b.snapshot, draftId).isEmpty())
        val renewed = account(1, cookie = 8)
        activate(renewed)
        assertEquals(edited, repository.read(renewed.snapshot, draftId))
        assertEquals(listOf(imported), repository.readAssets(renewed.snapshot, draftId))
        assertEquals(late, repository.read(renewed.snapshot, late.id))
    }

    @Test fun viewingOrSavingUnchangedContentKeepsQueueUntilEditOrExplicitPause(): Unit = runBlocking {
        activate(a)
        val content = DraftContent("排队的笔记")
        val draft = repository.create(a.snapshot, draftId, content)
        val queued = repository.queue(a.snapshot, draft.id, draft.revision)
        assertEquals(queued, repository.openEditor(a.snapshot, draft.id))
        assertEquals(queued, repository.edit(a.snapshot, draft.id, queued.revision, content))
        expect<DraftChanged> { repository.beginUpload(a, queued, sendAfter = false) }

        val edited = repository.edit(a.snapshot, draft.id, queued.revision, content.copy(manualTitle = "补充标题"))
        assertEquals(DraftStatus.EDITING, edited.status)
        expect<DraftChanged> { repository.prepareSubmission(a, draft.id, queued.revision) }
        val requeued = repository.queue(a.snapshot, draft.id, edited.revision)
        val paused = repository.pauseQueued(a.snapshot, draft.id, requeued.revision)
        assertEquals(DraftStatus.EDITING, paused.status)
        assertEquals(edited.manualTitle, paused.manualTitle)
        assertTrue(repository.queued(a, "", 10).isEmpty())
        expect<DraftChanged> { repository.beginUpload(a, requeued, sendAfter = true) }
    }

    @Test fun explicitLoginHandoffClaimsOnlyItsOneGuestDraft(): Unit = runBlocking {
        repository.observeSession(SessionSnapshot.Guest)
        val guest = repository.create(SessionSnapshot.Guest, draftId, DraftContent("要继续的笔记"))
        val other = repository.create(SessionSnapshot.Guest, id(4), DraftContent("另一条仍在访客目录"))
        val handoff = requireNotNull(repository.beginLogin(SessionSnapshot.Guest, guest.id))

        activate(a)
        assertNull(repository.read(a.snapshot, guest.id))
        val claimed = repository.claimAfterLogin(handoff, a)
        assertEquals(a.scope, claimed.scope)
        assertEquals(guest.body, claimed.body)
        assertEquals(guest.revision + 1, claimed.revision)
        assertEquals(listOf(guest.id), repository.list(a.snapshot).map { it.id })
        assertNull(repository.beginLogin(a.snapshot, guest.id))

        activate(b)
        expect<DraftChanged> { repository.claimAfterLogin(handoff, b) }
        assertNull(repository.read(b.snapshot, guest.id))
        repository.observeSession(SessionSnapshot.Guest)
        assertEquals(listOf(other.id), repository.list(SessionSnapshot.Guest).map { it.id })
    }

    @Test fun loginHandoffCannotClaimADraftEditedAfterTheRoundTripStarted(): Unit = runBlocking {
        repository.observeSession(SessionSnapshot.Guest)
        val draft = repository.create(SessionSnapshot.Guest, draftId, DraftContent("访客笔记"))
        val handoff = requireNotNull(repository.beginLogin(SessionSnapshot.Guest, draft.id))
        repository.edit(SessionSnapshot.Guest, draft.id, draft.revision, DraftContent("其他窗口更新"))
        activate(a)
        expect<DraftChanged> { repository.claimAfterLogin(handoff, a) }
        assertNull(repository.read(a.snapshot, draft.id))
    }

    @Test fun loginRoundTripFindsTheSameAccountDraftBoundWhileItWasOpen(): Unit = runBlocking {
        repository.observeSession(a.snapshot)
        val draft = repository.create(a.snapshot, draftId, DraftContent("等待登录"))
        val handoff = requireNotNull(repository.beginLogin(a.snapshot, draft.id))
        assertTrue(repository.rememberVerified(a))
        val renewed = account(1, cookie = 7)
        activate(renewed)
        assertEquals(draft.copy(scope = a.scope), repository.claimAfterLogin(handoff, renewed))
        activate(b)
        expect<DraftChanged> { repository.claimAfterLogin(handoff, b) }
    }

    @Test fun commitsFreezeBeforePostingAndReplaysUncertainPayloadWithSameId(): Unit = runBlocking {
        activate(a)
        val draft = repository.create(a.snapshot, draftId, DraftContent("原文", "用途", excluded = true))
        val frozen = repository.prepareSubmission(a, draft.id, draft.revision)
        assertEquals(frozen.payload.id, repository.read(a.snapshot, draft.id)?.requestId)
        assertEquals(DraftStatus.SUBMITTING, frozen.draft.status)
        assertFalse(frozen.wasFrozen)
        expect<DraftChanged> { repository.edit(a.snapshot, draft.id, frozen.draft.revision, DraftContent("不同正文")) }
        expect<DraftChanged> { repository.prepareSubmission(a, draft.id, draft.revision) }

        val uncertain = repository.failSubmission(a, frozen, null, "响应中断")
        assertEquals(DraftStatus.UNCERTAIN, uncertain.status)
        val replay = repository.prepareSubmission(a, draft.id, uncertain.revision)
        assertTrue(replay.wasFrozen)
        assertEquals(frozen.payload.id, replay.payload.id)
        assertEquals(frozen.payload.json, replay.payload.json)
        repository.finishSubmission(a, replay)
        assertNull(repository.read(a.snapshot, draft.id))
    }

    @Test fun rejectedInputUnfreezesAndCorrectionUsesNewId(): Unit = runBlocking {
        activate(a)
        for (status in listOf(400, 413, 422)) {
            val draft = repository.create(a.snapshot, UUID.randomUUID().toString(), DraftContent("原文"))
            val frozen = repository.prepareSubmission(a, draft.id, draft.revision)
            val rejected = repository.failSubmission(a, frozen, status, "请修正")
            assertEquals(DraftStatus.EDITING, rejected.status)
            assertNull(rejected.requestId)
            val updated = repository.edit(a.snapshot, draft.id, rejected.revision, DraftContent("已修正"))
            val again = repository.prepareSubmission(a, draft.id, updated.revision)
            assertNotEquals(frozen.payload.id, again.payload.id)
        }
        val empty = repository.create(a.snapshot, draftId, DraftContent(""))
        expect<InvalidCollectionPayload> { repository.prepareSubmission(a, empty.id, empty.revision) }
        assertEquals(empty, repository.read(a.snapshot, empty.id))
    }

    @Test fun accountSwitchClearsOldCatalogAndRejectsLateRefresh(): Unit = runBlocking {
        activate(a)
        val project = Project(id(5), "项目", "active")
        val tag = Tag(id(6), "标签", "标签", 2)
        repository.replaceProjects(a, listOf(project))
        repository.replaceTags(a, listOf(tag))
        assertEquals(project.id, repository.cachedProjects(a.snapshot).single().id)
        assertEquals(tag.id, repository.cachedTags(a.snapshot).single().id)
        repository.observeSession(SessionSnapshot.Guest)
        assertTrue(repository.cachedProjects(a.snapshot).isEmpty())
        assertTrue(repository.cachedTags(SessionSnapshot.Guest).isEmpty())
        assertTrue(database.catalog().projects(a.scope).isEmpty())
        assertTrue(database.catalog().tags(a.scope).isEmpty())
        activate(b)
        expect<DraftAccountChanged> { repository.replaceProjects(a, listOf(project)) }
        assertTrue(repository.cachedProjects(b.snapshot).isEmpty())
        assertTrue(repository.cachedTags(b.snapshot).isEmpty())
    }

    @Test fun listSelectsFirstImportedAssetAsCoverPathAndExcludesIncompleteOnes(): Unit = runBlocking {
        activate(a)
        val draft = repository.create(a.snapshot, draftId, DraftContent("带图草稿"))
        val importing = DraftAssetEntity(id(4), draftId, "$draftId/${id(4)}", "importing.png", "image/png", 10, 0, id(7),
            uploadState = AssetUploadState.IMPORTING)
        val failed = DraftAssetEntity(id(5), draftId, "$draftId/${id(5)}", "failed.png", "image/png", 10, 1, id(8),
            uploadState = AssetUploadState.IMPORT_FAILED)
        val second = DraftAssetEntity(id(6), draftId, "$draftId/${id(6)}", "second.png", "image/png", 10, 3, id(9),
            uploadState = AssetUploadState.READY)
        val first = DraftAssetEntity(id(10), draftId, "$draftId/${id(10)}", "first.png", "image/png", 10, 2, id(11),
            uploadState = AssetUploadState.LOCAL)
        listOf(importing, failed, second, first).forEach { database.assets().insert(it) }

        val summary = repository.list(a.snapshot).single { it.id == draft.id }
        assertEquals(first.localPath, summary.coverPath)

        val emptyDraft = repository.create(a.snapshot, id(12), DraftContent("仅失败图片"))
        database.assets().insert(
            DraftAssetEntity(id(13), emptyDraft.id, "${emptyDraft.id}/${id(13)}", "bad.png", "image/png", 0, 0, id(14),
                uploadState = AssetUploadState.IMPORT_FAILED),
        )
        assertNull(repository.list(a.snapshot).single { it.id == emptyDraft.id }.coverPath)
    }

    @Test fun coverFileResolvesValidLocalFilesAndRejectsInvalidPaths() {
        val tempRoot = File(RuntimeEnvironment.getApplication().cacheDir, "media-cover-test-${UUID.randomUUID()}")
        try {
            val validAssetId = id(20)
            val validPath = "$draftId/$validAssetId"
            val target = File(tempRoot, validPath)
            requireNotNull(target.parentFile).mkdirs()
            target.writeBytes(byteArrayOf(1, 2, 3))
            val storage = MediaStorage(tempRoot) { null }

            assertEquals(target.absoluteFile, storage.coverFile(draftId, validPath))
            assertNull(storage.coverFile(draftId, "$draftId/${id(21)}"))
            assertNull(storage.coverFile(draftId, "${id(22)}/$validAssetId"))
            assertNull(storage.coverFile(draftId, "../$validAssetId"))
            assertNull(storage.coverFile("not-a-uuid", validPath))
            assertNull(storage.coverFile(draftId, null))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private suspend fun activate(account: VerifiedAccount) {
        repository.observeSession(account.snapshot)
        assertTrue(repository.rememberVerified(account))
    }

    private suspend inline fun <reified T : Exception> expect(block: () -> Unit) {
        try {
            block()
            fail("Expected " + T::class.java.simpleName)
        } catch (error: Exception) {
            if (error !is T) throw error
        }
    }

    private fun account(number: Int, cookie: Int = number) = VerifiedAccount(
        id(number), null, "test-csrf-$number", "mint", "system",
        SessionScope.fromCookie("spark_session=test-cookie-$cookie"),
    )

    private fun id(number: Int) = "00000000-0000-4000-8000-${number.toString().padStart(12, '0')}"
}
