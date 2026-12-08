// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android

import android.app.Application
import android.system.Os
import fly.buraq.android.core.BuraqRepository
import fly.buraq.android.platform.TransferForegroundService

class BuraqApp : Application() {
    lateinit var repository: BuraqRepository
        private set

    override fun onCreate() {
        super.onCreate()
        runCatching { Os.setenv("TMPDIR", cacheDir.absolutePath, true) }
        TransferForegroundService.ensureChannels(this)
        repository = BuraqRepository(this)
        repository.bootstrap()
    }
}
