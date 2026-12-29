package cloud.stwqy.spark.feature.drafts

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import cloud.stwqy.spark.R
import cloud.stwqy.spark.core.designsystem.LocalSparkColors
import cloud.stwqy.spark.core.designsystem.SparkCloseIcon
import cloud.stwqy.spark.core.designsystem.SparkDivider
import cloud.stwqy.spark.core.designsystem.SparkHaptics
import cloud.stwqy.spark.core.designsystem.SparkMotion
import cloud.stwqy.spark.core.designsystem.SparkTextButton
import cloud.stwqy.spark.core.designsystem.sparkPressScale
import cloud.stwqy.spark.core.designsystem.sparkTween

@Composable
internal fun DraftCatalogPicker(ui: DraftUiState, model: DraftViewModel, modifier: Modifier = Modifier) {
    val picker = ui.picker ?: return
    val colors = LocalSparkColors.current
    val view = LocalView.current
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = LocalFocusManager.current
    val ids = if (picker.kind == CatalogKind.PROJECT) ui.content.projectIds else ui.content.tagIds
    val itemFadeIn = sparkTween<Float>(SparkMotion.Fast, SparkMotion.EaseOut)
    val itemFadeOut = sparkTween<Float>(SparkMotion.Instant, SparkMotion.EaseExit)
    val itemPlacement = sparkTween<IntOffset>()

    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            val header = if (ids.isEmpty()) {
                "选择${picker.kind.label}"
            } else {
                "选择${picker.kind.label}（已选 ${ids.size}）"
            }
            Text(
                header,
                Modifier.weight(1f).semantics { heading() },
                style = MaterialTheme.typography.titleMedium,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            SparkTextButton(onClick = {
                focus.clearFocus()
                keyboard?.hide()
                model.closePicker()
            }) { Text("完成") }
        }
        Box(
            Modifier
                .fillMaxWidth()
                .background(colors.surface, MaterialTheme.shapes.medium)
                .border(1.dp, colors.border, MaterialTheme.shapes.medium)
                .padding(start = 14.dp, end = 4.dp),
        ) {
            DraftTextField(
                text = picker.query,
                label = "搜索${picker.kind.label}",
                singleLine = true,
                leadingIcon = { Icon(painterResource(R.drawable.ic_search), null, Modifier.size(20.dp), colors.muted) },
                trailingIcon = if (picker.query.isNotEmpty()) {
                    {
                        val clear = remember { MutableInteractionSource() }
                        IconButton(
                            onClick = { model.searchPicker("", false) },
                            modifier = Modifier.sparkPressScale(clear).semantics { contentDescription = "清空搜索" },
                            interactionSource = clear,
                        ) {
                            SparkCloseIcon(color = colors.fgSoft, size = 16.dp)
                        }
                    }
                } else null,
                onChange = model::searchPicker,
            )
        }
        // Reserved 3dp track keeps the list from jumping as search requests start and settle.
        Box(Modifier.fillMaxWidth().height(3.dp)) {
            androidx.compose.animation.AnimatedVisibility(
                visible = picker.loading,
                enter = fadeIn(sparkTween(SparkMotion.Instant, SparkMotion.EaseOut)),
                exit = fadeOut(sparkTween(SparkMotion.Fast, SparkMotion.EaseExit)),
            ) {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth().height(3.dp),
                    trackColor = colors.surfaceMuted,
                    strokeCap = StrokeCap.Round,
                )
            }
        }
        LazyColumn(
            Modifier.fillMaxWidth().heightIn(min = 64.dp, max = 300.dp),
        ) {
            if (picker.notice != null) {
                item(key = "notice") {
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = MaterialTheme.shapes.small,
                        color = colors.surfaceMuted,
                        contentColor = colors.fgSoft,
                    ) {
                        Row(
                            Modifier.fillMaxWidth().padding(start = 12.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(picker.notice, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                            if (ui.online && !picker.loading) {
                                SparkTextButton(onClick = model::retryPicker) { Text("刷新") }
                            }
                        }
                    }
                }
            }
            if (!picker.loading && picker.options.isEmpty() && picker.notice == null) {
                item(key = "empty") {
                    val empty = if (picker.query.isBlank()) {
                        "还没有${picker.kind.label}，可以先保存后再归类"
                    } else {
                        "没有找到匹配的${picker.kind.label}"
                    }
                    Text(
                        empty,
                        Modifier.padding(vertical = 14.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgSoft,
                    )
                }
            }
            items(picker.options, key = { it.id }) { option ->
                val checked = option.id in ids
                val rowInteraction = remember { MutableInteractionSource() }
                val rowColor by animateColorAsState(
                    targetValue = if (checked) colors.primary else colors.fg,
                    animationSpec = sparkTween(SparkMotion.Fast, SparkMotion.EaseOut),
                    label = "pickerRowColor",
                )
                Column(Modifier.animateItem(fadeInSpec = itemFadeIn, placementSpec = itemPlacement, fadeOutSpec = itemFadeOut)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 62.dp)
                            .sparkPressScale(rowInteraction, pressedScale = 0.98f)
                            .toggleable(
                                value = checked,
                                interactionSource = rowInteraction,
                                indication = LocalIndication.current,
                                role = Role.Checkbox,
                                onValueChange = {
                                    SparkHaptics.tick(view)
                                    model.toggleChoice(picker.kind, option.id)
                                },
                            ),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val project = picker.kind == CatalogKind.PROJECT
                        Icon(painterResource(if (project) R.drawable.ic_folder else R.drawable.ic_mark), null, Modifier.size(21.dp), rowColor)
                        Text(
                            if (project) option.name else "#${option.name}",
                            Modifier.weight(1f),
                            color = rowColor,
                            style = MaterialTheme.typography.bodyLarge,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (checked) Icon(painterResource(R.drawable.ic_check), null, tint = rowColor)
                    }
                    SparkDivider(Modifier.padding(start = 35.dp))
                }
            }
            if (picker.cursor != null) {
                item(key = "more") {
                    SparkTextButton(onClick = model::nextPickerPage, enabled = !picker.loading) { Text("加载更多") }
                }
            }
        }
    }
}
