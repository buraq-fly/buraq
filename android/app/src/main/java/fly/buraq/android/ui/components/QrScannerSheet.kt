// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.ui.components

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.FlashlightOff
import androidx.compose.material.icons.outlined.FlashlightOn
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import fly.buraq.android.ui.theme.BuraqThemeTokens
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure-FOSS CameraX + ZXing QR scanner (zero Google ML Kit / Play Services dependency).
 * Scans both Buraq transfer URLs (preserving the #key fragment) and 6-word Nearby codes.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun QrScannerSheet(
    /** Whether a code is one Buraq can open. Any other keeps the camera looking. */
    accepts: (String) -> Boolean,
    onScanned: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = BuraqThemeTokens.colors
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var hasCamera by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    // Android stops asking after two refusals and answers "no" by itself, so the button has to
    // lead to the settings instead.
    var blocked by remember { mutableStateOf(false) }
    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasCamera = granted
        blocked = !granted && context.findActivity()
            ?.shouldShowRequestPermissionRationale(Manifest.permission.CAMERA) == false
    }
    LifecycleResumeEffect(Unit) {
        // Back from the settings page.
        hasCamera = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        onPauseOrDispose { }
    }
    var cameraFailed by remember { mutableStateOf(false) }
    var foreign by remember { mutableStateOf(false) }
    var camera by remember { mutableStateOf<Camera?>(null) }
    var torch by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        if (!hasCamera) permissionLauncher.launch(Manifest.permission.CAMERA)
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = "Scan a Buraq QR code",
                style = MaterialTheme.typography.titleLarge,
                color = colors.ink,
            )
            Text(
                text = if (foreign) {
                    "That code isn’t from Buraq. Still looking."
                } else {
                    "Point at a link Scan Pass or a Nearby transfer QR."
                },
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                style = MaterialTheme.typography.bodySmall,
                color = if (foreign) colors.accent else colors.muted,
            )

            if (cameraFailed) {
                Text(
                    text = "The camera could not start. Close this and paste the link or code instead.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.ink,
                )
            } else if (hasCamera) {
                val executor = remember { Executors.newSingleThreadExecutor() }
                val fired = remember { AtomicBoolean(false) }
                val closed = remember { AtomicBoolean(false) }
                val bound = remember { AtomicReference<ProcessCameraProvider?>(null) }

                DisposableEffect(Unit) {
                    onDispose {
                        // The camera is tied to the whole screen, not this sheet: without letting go
                        // here it would keep running, with Android's camera dot on, after closing.
                        closed.set(true)
                        bound.getAndSet(null)?.let { runCatching { it.unbindAll() } }
                        executor.shutdown()
                    }
                }

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .aspectRatio(1f)
                        .clip(RoundedCornerShape(20.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    AndroidView(
                        modifier = Modifier.fillMaxSize(),
                        factory = { ctx ->
                            val previewView = PreviewView(ctx)
                            val providerFuture = ProcessCameraProvider.getInstance(ctx)
                            providerFuture.addListener(
                                {
                                    if (closed.get()) return@addListener
                                    val provider = runCatching { providerFuture.get() }.getOrElse {
                                        cameraFailed = true
                                        return@addListener
                                    }
                                    val preview = Preview.Builder().build().also {
                                        it.surfaceProvider = previewView.surfaceProvider
                                    }
                                    val analyzer = ImageAnalysis.Builder()
                                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                        .build()
                                    val reader = MultiFormatReader().apply {
                                        setHints(
                                            mapOf(
                                                DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                                                DecodeHintType.TRY_HARDER to true,
                                            ),
                                        )
                                    }
                                    analyzer.setAnalyzer(executor) { proxy ->
                                        decodeQr(proxy, reader)?.let { text ->
                                            if (!accepts(text)) {
                                                previewView.post { foreign = true }
                                            } else if (fired.compareAndSet(false, true)) {
                                                previewView.post { onScanned(text) }
                                            }
                                        }
                                        proxy.close()
                                    }
                                    runCatching {
                                        provider.unbindAll()
                                        camera = provider.bindToLifecycle(
                                            lifecycleOwner,
                                            CameraSelector.DEFAULT_BACK_CAMERA,
                                            preview,
                                            analyzer,
                                        )
                                        bound.set(provider)
                                    }.onFailure { cameraFailed = true }
                                },
                                ContextCompat.getMainExecutor(ctx),
                            )
                            previewView
                        },
                    )
                    Surface(
                        modifier = Modifier.fillMaxSize(0.66f),
                        shape = RoundedCornerShape(18.dp),
                        color = androidx.compose.ui.graphics.Color.Transparent,
                        border = BorderStroke(2.dp, colors.warm),
                    ) {}
                    if (camera?.cameraInfo?.hasFlashUnit() == true) {
                        FilledTonalIconButton(
                            onClick = {
                                torch = !torch
                                camera?.cameraControl?.enableTorch(torch)
                            },
                            modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp),
                        ) {
                            Icon(
                                if (torch) Icons.Outlined.FlashlightOff else Icons.Outlined.FlashlightOn,
                                contentDescription = if (torch) "Turn the light off" else "Turn the light on",
                            )
                        }
                    }
                }
            } else {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = colors.zone,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "Camera access is needed to scan QR codes.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.ink,
                        )
                        Button(
                            onClick = {
                                if (blocked) {
                                    val settings = Intent(
                                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                        Uri.fromParts("package", context.packageName, null),
                                    )
                                    runCatching { context.startActivity(settings) }
                                } else {
                                    permissionLauncher.launch(Manifest.permission.CAMERA)
                                }
                            },
                        ) {
                            Text(if (blocked) "Open settings" else "Allow camera")
                        }
                    }
                }
            }

            TextButton(onClick = onDismiss) {
                Text("Close")
            }
            Spacer(Modifier.height(6.dp))
        }
    }
}

private fun decodeQr(proxy: ImageProxy, reader: MultiFormatReader): String? {
    val plane = proxy.planes.firstOrNull() ?: return null
    val buffer = plane.buffer
    val bytes = ByteArray(buffer.remaining())
    buffer.get(bytes)
    val source = PlanarYUVLuminanceSource(
        bytes,
        plane.rowStride,
        proxy.height,
        0,
        0,
        proxy.width,
        proxy.height,
        false,
    )
    return runCatching {
        reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
    }.getOrNull().also {
        reader.reset()
    }
}
