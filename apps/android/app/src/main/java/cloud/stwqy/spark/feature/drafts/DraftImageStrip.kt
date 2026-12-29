package cloud.stwqy.spark.feature.drafts

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import cloud.stwqy.spark.R
import cloud.stwqy.spark.core.designsystem.LocalSparkColors
import cloud.stwqy.spark.core.designsystem.LocalSparkReducedMotion
import cloud.stwqy.spark.core.designsystem.LocalSparkStatusColors
import cloud.stwqy.spark.core.designsystem.SparkCloseIcon
import cloud.stwqy.spark.core.designsystem.SparkHaptics
import cloud.stwqy.spark.core.designsystem.SparkMotion
import cloud.stwqy.spark.core.designsystem.SparkTextButton
import cloud.stwqy.spark.core.designsystem.sparkPressScale
import cloud.stwqy.spark.core.designsystem.sparkTween
import cloud.stwqy.spark.core.storage.AssetUploadState
import coil.compose.AsyncImage
import coil.request.CachePolicy
import coil.request.ImageRequest
import kotlinx.coroutines.launch

@Composable
internal fun DraftImageStrip(ui: DraftUiState, model: DraftViewModel) {
    if (ui.images.isEmpty()) return
    key(ui.draft?.id) {
        var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
        val index = ui.images.indexOfFirst { it.asset.id == selectedId }.coerceAtLeast(0)
        val image = ui.images.getOrNull(index)
        if (image != null) {
            val label = "图片 ${index + 1}"
            val colors = LocalSparkColors.current
            val reducedMotion = LocalSparkReducedMotion.current
            val view = LocalView.current
            val scope = rememberCoroutineScope()
            val pagerState = rememberPagerState(initialPage = index) { ui.images.size }
            val imageIds = ui.images.map { it.asset.id }

            LaunchedEffect(imageIds) {
                if (ui.images.isNotEmpty() && pagerState.currentPage >= ui.images.size) {
                    pagerState.scrollToPage(ui.images.lastIndex)
                }
            }
            LaunchedEffect(pagerState, imageIds) {
                snapshotFlow { pagerState.settledPage }.collect { page ->
                    ui.images.getOrNull(page.coerceIn(0, ui.images.lastIndex))?.asset?.id?.let { id ->
                        if (selectedId != id) selectedId = id
                    }
                }
            }

            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                val previewHeight = (LocalConfiguration.current.screenHeightDp * 0.28f).dp.coerceIn(144.dp, 248.dp)
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(previewHeight)
                        .clip(MaterialTheme.shapes.large)
                        .background(colors.surfaceMuted)
                        .border(1.dp, colors.border, MaterialTheme.shapes.large),
                ) {
                    HorizontalPager(
                        state = pagerState,
                        userScrollEnabled = ui.images.size > 1,
                        modifier = Modifier.matchParentSize(),
                        key = { page -> ui.images.getOrNull(page)?.asset?.id ?: page },
                    ) { page ->
                        val pageImage = ui.images.getOrNull(page)
                        if (pageImage != null) {
                            DraftPhoto(pageImage, "图片 ${page + 1}", ContentScale.Fit, Modifier.fillMaxWidth().height(previewHeight))
                        }
                    }
                    if (ui.images.size > 1) {
                        Text(
                            "${index + 1} / ${ui.images.size}",
                            Modifier.align(Alignment.BottomEnd).padding(12.dp)
                                .background(colors.surface, CircleShape).padding(horizontal = 10.dp, vertical = 4.dp),
                            color = colors.fg,
                            style = MaterialTheme.typography.labelSmall,
                        )
                    }
                    if (ui.draft?.frozen == false) {
                        val remove = remember { MutableInteractionSource() }
                        IconButton(
                            onClick = {
                                SparkHaptics.tick(view)
                                model.removeImage(image.asset.id)
                            },
                            enabled = ui.canEdit,
                            interactionSource = remove,
                            modifier = Modifier.align(Alignment.TopEnd).padding(4.dp).size(48.dp)
                                .sparkPressScale(remove, enabled = ui.canEdit).semantics { contentDescription = "移除$label" },
                        ) {
                            Box(Modifier.size(32.dp).background(colors.surface, CircleShape), Alignment.Center) {
                                SparkCloseIcon(color = if (ui.canEdit) colors.fg else colors.muted, size = 18.dp)
                            }
                        }
                    }
                }
                if (ui.images.size > 1) {
                    val thumbnails = rememberLazyListState(initialFirstVisibleItemIndex = index)
                    LaunchedEffect(index, image.asset.id) {
                        if (thumbnails.layoutInfo.visibleItemsInfo.none { it.index == index }) thumbnails.scrollToItem(index)
                    }
                    LazyRow(
                        modifier = Modifier.fillMaxWidth().selectableGroup(),
                        state = thumbnails,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        itemsIndexed(ui.images, key = { _, item -> item.asset.id }) { position, item ->
                            val selected = position == index
                            val interaction = remember { MutableInteractionSource() }
                            val shape = RoundedCornerShape(13.dp)
                            val state = ui.imageProgress[item.asset.id]?.state ?: item.asset.uploadState
                            val importing = ui.importStatus(item.asset) == DraftImageImport.READING
                            val failed = !importing && (item.file == null || state.importIncomplete || state == AssetUploadState.FAILED)
                            val description = when {
                                failed -> "图片 ${position + 1}，需要处理"
                                importing -> "图片 ${position + 1}，读取中"
                                else -> "图片 ${position + 1}"
                            }
                            Box(
                                Modifier.size(58.dp).sparkPressScale(interaction)
                                    .clip(shape)
                                    .background(colors.surfaceMuted)
                                    .border(if (selected) 2.dp else 1.dp, if (selected) colors.primary else colors.border, shape)
                                    .selectable(
                                        selected = selected,
                                        interactionSource = interaction,
                                        indication = LocalIndication.current,
                                        role = Role.Tab,
                                        onClick = {
                                            SparkHaptics.tick(view)
                                            selectedId = item.asset.id
                                            scope.launch {
                                                if (reducedMotion) pagerState.scrollToPage(position)
                                                else pagerState.animateScrollToPage(position)
                                            }
                                        },
                                    ).semantics { contentDescription = description },
                            ) {
                                DraftPhoto(item, null, ContentScale.Crop, Modifier.matchParentSize())
                                if (failed) {
                                    val status = LocalSparkStatusColors.current
                                    Box(
                                        Modifier.align(Alignment.TopEnd).padding(4.dp).size(20.dp).background(status.danger, CircleShape),
                                        contentAlignment = Alignment.Center,
                                    ) { Text("!", color = colors.surface, style = MaterialTheme.typography.labelSmall) }
                                }
                            }
                        }
                    }
                }
                key(image.asset.id) { ImageTransfer(ui, model, image, label) }
            }
        }
    }
}

@Composable
private fun DraftPhoto(image: DraftImage, label: String?, scale: ContentScale, modifier: Modifier) {
    val context = LocalContext.current
    val reducedMotion = LocalSparkReducedMotion.current
    val request = remember(context, image.file, reducedMotion) {
        image.file?.let { file ->
            ImageRequest.Builder(context)
                .data(file)
                .crossfade(if (reducedMotion) 0 else SparkMotion.Fast)
                .memoryCachePolicy(CachePolicy.DISABLED)
                .diskCachePolicy(CachePolicy.DISABLED)
                .build()
        }
    }
    if (request == null) {
        Box(modifier, Alignment.Center) {
            Icon(painterResource(R.drawable.ic_photo), label, tint = LocalSparkColors.current.muted)
        }
    } else {
        AsyncImage(request, label, modifier, contentScale = scale, error = painterResource(R.drawable.ic_photo))
    }
}

@Composable
private fun ImageTransfer(ui: DraftUiState, model: DraftViewModel, image: DraftImage, label: String) {
    val colors = LocalSparkColors.current
    val statusColors = LocalSparkStatusColors.current
    val view = LocalView.current
    val asset = image.asset
    val uploading = ui.imageProgress[asset.id]
    val state = uploading?.state ?: asset.uploadState
    val importStatus = ui.importStatus(asset)
    val importing = importStatus == DraftImageImport.READING
    val interrupted = !ui.sending && !ui.busy &&
        (state == AssetUploadState.UPLOADING || state == AssetUploadState.VERIFYING)
    val error = when {
        importing -> null
        state.importIncomplete -> asset.errorMessage ?: "请重新选择这张图"
        image.file == null -> "图片不可读，请移除"
        state == AssetUploadState.FAILED -> asset.errorMessage ?: "上传失败，可重试"
        else -> null
    }
    val statusText = when (state) {
        AssetUploadState.LOCAL -> null
        AssetUploadState.UPLOADING -> if (interrupted) "待续传" else "上传中"
        AssetUploadState.VERIFYING -> if (interrupted) "待确认" else "核验中…"
        AssetUploadState.READY -> "已上传"
        AssetUploadState.FAILED -> "上传失败"
        AssetUploadState.IMPORTING, AssetUploadState.IMPORT_FAILED -> when (importStatus) {
            DraftImageImport.READING -> "读取中…"
            DraftImageImport.INTERRUPTED -> "读取中断"
            DraftImageImport.FAILED -> "导入失败"
            null -> null
        }
    }
    val showRetryUpload = ui.draft?.frozen == false && (interrupted || state == AssetUploadState.FAILED) && image.file != null
    val showPicker = asset.uploadState.importIncomplete && !importing && ui.draft?.frozen == false
    val showRetryImport = showPicker && model.canRetryImport(asset)
    val progressModifier = Modifier.fillMaxWidth().height(3.dp)
    val progress = uploading?.fraction
    if (progress != null) {
        val fraction by animateFloatAsState(
            targetValue = progress.coerceIn(0f, 1f),
            animationSpec = sparkTween(SparkMotion.Fast, SparkMotion.EaseOut),
            label = "imageUploadProgress",
        )
        LinearProgressIndicator(
            progress = { fraction }, modifier = progressModifier, trackColor = colors.surfaceMuted, strokeCap = StrokeCap.Round,
        )
    } else if (importing || !interrupted && (state == AssetUploadState.UPLOADING || state == AssetUploadState.VERIFYING)) {
        LinearProgressIndicator(modifier = progressModifier, trackColor = colors.surfaceMuted, strokeCap = StrokeCap.Round)
    }
    if (statusText != null || showRetryUpload || showPicker) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            if (statusText != null) {
                val color = when {
                    error != null -> statusColors.danger
                    state == AssetUploadState.READY -> statusColors.success
                    else -> colors.fgSoft
                }
                Text(statusText, Modifier.weight(1f), color = color, style = MaterialTheme.typography.labelMedium)
            }
            if (showRetryUpload || showRetryImport) {
                SparkTextButton(
                    onClick = {
                        SparkHaptics.tick(view)
                        model.retryImage(asset.id)
                    },
                    enabled = ui.canEdit && (!showRetryUpload || ui.canSend),
                    modifier = Modifier.semantics { contentDescription = "重试$label" },
                ) { Text("重试") }
            }
            if (showPicker) {
                SparkTextButton(
                    onClick = { model.chooseImage(asset.id) },
                    enabled = ui.canEdit,
                    modifier = Modifier.semantics { contentDescription = "重新选择$label" },
                ) { Text("重新选择") }
            }
        }
    }
    if (error != null) Text(error, color = statusColors.danger, style = MaterialTheme.typography.bodySmall)
}
