// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class ThemeMode(val wire: String, val label: String) {
    SYSTEM("system", "System"),
    LIGHT("light", "Light"),
    DARK("dark", "Dark");

    companion object {
        fun parse(v: String?): ThemeMode = entries.firstOrNull { it.wire == v } ?: SYSTEM
    }
}

class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("buraq_prefs", Context.MODE_PRIVATE)

    private val _theme = MutableStateFlow(ThemeMode.parse(sp.getString("theme", null)))
    val theme: StateFlow<ThemeMode> = _theme.asStateFlow()

    private val _warnMetered = MutableStateFlow(sp.getBoolean("warn_metered", true))
    val warnMetered: StateFlow<Boolean> = _warnMetered.asStateFlow()

    private val _biometricLock = MutableStateFlow(sp.getBoolean("biometric_lock", false))
    val biometricLock: StateFlow<Boolean> = _biometricLock.asStateFlow()

    private val _supportDismissedUntil = MutableStateFlow(sp.getLong("support_dismissed_until", 0L))
    val supportDismissedUntil: StateFlow<Long> = _supportDismissedUntil.asStateFlow()

    private val _guide = MutableStateFlow(readGuide())
    val guide: StateFlow<GuideState> = _guide.asStateFlow()

    /** Who was signed in last, so opening the app without internet does not show them as a guest. */
    private val _handle = MutableStateFlow(sp.getString("handle", null))
    val handle: StateFlow<String?> = _handle.asStateFlow()

    fun setHandle(handle: String?) {
        if (_handle.value == handle) return
        sp.edit().putString("handle", handle).apply()
        _handle.value = handle
    }

    fun setTheme(mode: ThemeMode) {
        sp.edit().putString("theme", mode.wire).apply()
        _theme.value = mode
    }

    fun setWarnMetered(enabled: Boolean) {
        sp.edit().putBoolean("warn_metered", enabled).apply()
        _warnMetered.value = enabled
    }

    fun setBiometricLock(enabled: Boolean) {
        sp.edit().putBoolean("biometric_lock", enabled).apply()
        _biometricLock.value = enabled
    }

    fun dismissSupportFor30Days() {
        val until = System.currentTimeMillis() + 30L * 24L * 60L * 60L * 1000L
        sp.edit().putLong("support_dismissed_until", until).apply()
        _supportDismissedUntil.value = until
    }

    fun completeGuideStep(step: GuideStepId) {
        val cur = _guide.value
        if (step in cur.seen) return
        writeGuide(cur.copy(seen = cur.seen + step))
    }

    fun recordGuideSend() {
        val cur = _guide.value
        writeGuide(cur.copy(sends = cur.sends + 1))
    }

    fun silenceGuide() {
        val cur = _guide.value
        if (cur.silenced) return
        writeGuide(cur.copy(silenced = true))
    }

    fun resetGuide() {
        val cur = _guide.value
        writeGuide(GuideState(seen = emptySet(), silenced = false, sends = cur.sends))
    }

    private fun readGuide(): GuideState {
        val rawSeen = sp.getStringSet("guide_seen", emptySet()).orEmpty()
        val seen = rawSeen.mapNotNull(GuideStepId::fromWire).toSet()
        return GuideState(
            seen = seen,
            silenced = sp.getBoolean("guide_silenced", false),
            sends = sp.getInt("guide_sends", 0).coerceAtLeast(0),
        )
    }

    private fun writeGuide(next: GuideState) {
        sp.edit()
            .putStringSet("guide_seen", next.seen.map { it.wire }.toSet())
            .putBoolean("guide_silenced", next.silenced)
            .putInt("guide_sends", next.sends)
            .apply()
        _guide.value = next
    }
}
