// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.core

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import fly.buraq.android.platform.AndroidKeystoreBridge
import java.net.Inet4Address
import java.net.NetworkInterface
import uniffi.buraq_mobile.LocalInterface
import uniffi.buraq_mobile.MobileException
import uniffi.buraq_mobile.PlatformBridge

/**
 * Implements Rust's PlatformBridge callback interface on Android:
 * hardware-backed Keystore, Wi-Fi MulticastLock for Nearby, and active IPv4 interface enumeration.
 */
class PlatformHooks(
    private val context: Context,
    private val onAwakeChange: (Boolean) -> Unit,
) : PlatformBridge {
    private val keystore = AndroidKeystoreBridge(context)
    private var multicastLock: WifiManager.MulticastLock? = null

    override fun keystoreGetOrCreate(account: String, create: ByteArray?): ByteArray? {
        return try {
            keystore.getOrCreate(account, create)
        } catch (e: Exception) {
            throw MobileException.Problem(
                detail = "Android Keystore failed: ${e.message ?: "unavailable"}",
                hint = null,
                cancelled = false,
                passphrase = false,
                missing = false,
                outdated = false,
            )
        }
    }

    override fun setAwake(busy: Boolean) {
        onAwakeChange(busy)
    }

    @Synchronized
    override fun setMulticastLock(active: Boolean) {
        if (active) {
            if (multicastLock == null) {
                val wm = context.applicationContext.getSystemService(WifiManager::class.java)
                multicastLock = wm?.createMulticastLock("Buraq:NearbyMulticast")?.apply {
                    setReferenceCounted(false)
                }
            }
            runCatching { multicastLock?.takeIf { !it.isHeld }?.acquire() }
        } else {
            runCatching { multicastLock?.takeIf { it.isHeld }?.release() }
        }
    }

    override fun localIpv4Interfaces(): List<LocalInterface> {
        val result = mutableListOf<LocalInterface>()
        val cm = context.getSystemService(ConnectivityManager::class.java)
        val lp = cm?.activeNetwork?.let { net ->
            val caps = cm.getNetworkCapabilities(net)
            if (caps != null && (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
            ) {
                cm.getLinkProperties(net)
            } else {
                null
            }
        }
        lp?.linkAddresses?.forEach { linkAddr ->
            val addr = linkAddr.address
            if (addr is Inet4Address && !addr.isLoopbackAddress) {
                val ip = addr.hostAddress ?: return@forEach
                val broadcast = computeBroadcast(addr.address, linkAddr.prefixLength)
                result += LocalInterface(ip = ip, broadcast = broadcast)
            }
        }
        if (result.isNotEmpty()) return result

        // Fallback via Java NetworkInterface if ConnectivityManager returned nothing.
        runCatching {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return result
            while (ifaces.hasMoreElements()) {
                val ni = ifaces.nextElement()
                if (!ni.isUp || ni.isLoopback) continue
                for (ia in ni.interfaceAddresses) {
                    val addr = ia.address
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        val bcast = (ia.broadcast as? Inet4Address)?.hostAddress
                        result += LocalInterface(ip = ip, broadcast = bcast)
                    }
                }
            }
        }
        return result
    }

    /**
     * Whether a link can work right now. A network that Android could not check may still reach the
     * internet, so that is only a hint and never a reason to refuse.
     */
    fun network(): NetworkReach {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return NetworkReach.OPEN
        val caps = cm.getNetworkCapabilities(cm.activeNetwork ?: return NetworkReach.NONE) ?: return NetworkReach.NONE
        return if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) NetworkReach.OPEN else NetworkReach.UNSURE
    }

    fun isMeteredConnection(): Boolean {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return false
        return cm.isActiveNetworkMetered
    }

    private fun computeBroadcast(ipBytes: ByteArray, prefixLen: Int): String? {
        if (ipBytes.size != 4 || prefixLen !in 1..30) return null
        val mask = -1 shl (32 - prefixLen)
        val ipInt = ((ipBytes[0].toInt() and 0xFF) shl 24) or
            ((ipBytes[1].toInt() and 0xFF) shl 16) or
            ((ipBytes[2].toInt() and 0xFF) shl 8) or
            (ipBytes[3].toInt() and 0xFF)
        val bcast = ipInt or mask.inv()
        return "${(bcast ushr 24) and 0xFF}.${(bcast ushr 16) and 0xFF}.${(bcast ushr 8) and 0xFF}.${bcast and 0xFF}"
    }
}

/** How far the phone reaches: nowhere, some network that may lack internet, or the internet. */
enum class NetworkReach { NONE, UNSURE, OPEN }
