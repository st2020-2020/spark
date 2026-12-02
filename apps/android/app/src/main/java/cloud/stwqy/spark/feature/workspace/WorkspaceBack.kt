package cloud.stwqy.spark.feature.workspace

import cloud.stwqy.spark.core.config.AppConfig
import org.json.JSONObject

// Runs only on a hardware/gesture back. The result grants one history step in this document.
internal val workspaceBackScript = """
    (function () {
        if (window.top !== window || window.location.origin !== ${JSONObject.quote(AppConfig.ORIGIN)}) return false;
        var request = { allowNavigation: null };
        window.dispatchEvent(new CustomEvent('spark:system-back', { detail: request }));
        if (request.allowNavigation !== null) return request.allowNavigation === true;

        // Older deployed pages have no back event. Use their existing dismiss controls so
        // a capture sheet can ask about pending uploads and keep the draft if the user stays.
        var layers = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], .sp-aa-popover, .sp-mention');
        for (var i = layers.length - 1; i >= 0; i--) {
            var layer = layers[i];
            if (layer.closest('[aria-hidden="true"], [inert]') || !layer.getClientRects().length) continue;
            if (layer.getAttribute('aria-modal') === 'true') {
                var close = layer.querySelector('.sp-modal-head button[aria-label="关闭弹窗"], .sp-drawer-head button[aria-label="关闭导航菜单"], .sp-lightbox-head button[aria-label="关闭图片预览"]');
                if (close) { close.click(); return false; }
            }
            (document.activeElement || layer).dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Escape', bubbles: true, cancelable: true
            }));
            return false;
        }
        return !document.querySelector('[data-pending-images]') || window.confirm('离开后，未保存的图片需要重新选择。仍要离开吗？');
    })()
""".trimIndent()
