package com.generalsx.zerohour;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * Online API endpoints: uses the player's configured private DFG Zero Hour Online
 * server URL when set, falling back to public GeneralsOnline endpoints otherwise.
 */
final class LegacyOnlineEndpoints {
    static final String DEFAULT_API_HOST = "api.playgenerals.online";
    static final String MIRROR_API_HOST = "api-ru.playgenerals.online";
    static final String BROWSER_HOST = "www.playgenerals.online";
    static final String BROWSER_BASE = "https://" + BROWSER_HOST;
    static final String DEFAULT_DFG_SERVER_URL = "https://zh.dfgaming.net";
    private static final String LEGACY_PATH = "/env/prod/contract/1/";

    private static final String PREFS_CUSTOM = "dfg_online_server";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_USE_CUSTOM = "use_custom";
    private static final String KEY_NICKNAME = "last_nickname";
    private static final String KEY_PASSCODE = "last_passcode";

    final String primaryHost;
    final String alternateHost;
    final String customBaseUrl; // e.g. "https://zh.dfgaming.net" or null

    LegacyOnlineEndpoints(String preferredHost) {
        this(preferredHost, null);
    }

    LegacyOnlineEndpoints(String preferredHost, String customBaseUrl) {
        this.customBaseUrl = normalizeBaseUrl(customBaseUrl);
        boolean preferMirror = MIRROR_API_HOST.equals(preferredHost);
        primaryHost = preferMirror ? MIRROR_API_HOST : DEFAULT_API_HOST;
        alternateHost = preferMirror ? DEFAULT_API_HOST : MIRROR_API_HOST;
    }

    static String normalizeBaseUrl(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        while (s.endsWith("/")) {
            s = s.substring(0, s.length() - 1);
        }
        if (s.isEmpty()) return null;
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "https://" + s;
        }
        return s;
    }

    static SharedPreferences customPrefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS_CUSTOM, Context.MODE_PRIVATE);
    }

    static String savedCustomServerUrl(Context ctx) {
        String saved = customPrefs(ctx).getString(KEY_SERVER_URL, DEFAULT_DFG_SERVER_URL);
        String norm = normalizeBaseUrl(saved);
        return norm != null ? norm : DEFAULT_DFG_SERVER_URL;
    }

    static boolean isUsingCustomServer(Context ctx) {
        return customPrefs(ctx).getBoolean(KEY_USE_CUSTOM, false);
    }

    static String savedNickname(Context ctx) {
        return customPrefs(ctx).getString(KEY_NICKNAME, "");
    }

    static String savedPasscode(Context ctx) {
        return customPrefs(ctx).getString(KEY_PASSCODE, "");
    }

    static void saveCustomServerConfig(Context ctx, String serverUrl, String nickname, String passcode, boolean active) {
        String norm = normalizeBaseUrl(serverUrl);
        customPrefs(ctx).edit()
            .putString(KEY_SERVER_URL, norm != null ? norm : DEFAULT_DFG_SERVER_URL)
            .putString(KEY_NICKNAME, nickname != null ? nickname.trim() : "")
            .putString(KEY_PASSCODE, passcode != null ? passcode.trim() : "")
            .putBoolean(KEY_USE_CUSTOM, active)
            .apply();
    }

    static void setUsingCustomServer(Context ctx, boolean active) {
        customPrefs(ctx).edit().putBoolean(KEY_USE_CUSTOM, active).apply();
    }

    static LegacyOnlineEndpoints load(Context ctx) {
        if (isUsingCustomServer(ctx)) {
            return new LegacyOnlineEndpoints(DEFAULT_API_HOST, savedCustomServerUrl(ctx));
        }
        return loadPublic(ctx);
    }

    static LegacyOnlineEndpoints loadPublic(Context ctx) {
        return new LegacyOnlineEndpoints(UpdateManager.signedConfig(ctx,
            "online_legacy_primary_host", DEFAULT_API_HOST), null);
    }

    boolean isCustom() {
        return customBaseUrl != null && !customBaseUrl.isEmpty();
    }

    String primaryBase() {
        if (isCustom()) {
            return customBaseUrl + LEGACY_PATH;
        }
        return "https://" + primaryHost + LEGACY_PATH;
    }

    String alternateBase() {
        if (isCustom()) {
            return customBaseUrl + LEGACY_PATH;
        }
        return "https://" + alternateHost + LEGACY_PATH;
    }

    LegacyOnlineEndpoints reversed() {
        if (isCustom()) {
            return this;
        }
        return new LegacyOnlineEndpoints(alternateHost, null);
    }
}
