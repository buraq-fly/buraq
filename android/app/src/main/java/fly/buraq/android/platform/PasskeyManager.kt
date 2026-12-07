// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
package fly.buraq.android.platform

import android.app.Activity
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.CreateCredentialCancellationException
import androidx.credentials.exceptions.CreateCredentialException
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException

sealed class PasskeyOutcome {
    data class Success(val responseJson: String) : PasskeyOutcome()
    data object Cancelled : PasskeyOutcome()
    data class FallbackNeeded(val reason: String) : PasskeyOutcome()
}

/**
 * Native Android Credential Manager passkey authentication and registration.
 * Zero browser switch when Digital Asset Links matches this APK's signing certificate.
 */
object PasskeyManager {
    suspend fun signIn(activity: Activity, requestJson: String): PasskeyOutcome {
        val manager = CredentialManager.create(activity)
        val option = GetPublicKeyCredentialOption(requestJson = requestJson)
        val request = GetCredentialRequest(listOf(option))
        return try {
            val result = manager.getCredential(context = activity, request = request)
            val cred = result.credential as? PublicKeyCredential
                ?: return PasskeyOutcome.FallbackNeeded("No passkey returned by credential provider.")
            PasskeyOutcome.Success(cred.authenticationResponseJson)
        } catch (_: GetCredentialCancellationException) {
            PasskeyOutcome.Cancelled
        } catch (_: NoCredentialException) {
            PasskeyOutcome.FallbackNeeded("No Buraq passkey was found on this device.")
        } catch (e: GetCredentialException) {
            PasskeyOutcome.FallbackNeeded(e.errorMessage?.toString() ?: e.message ?: "Passkey sign-in unavailable.")
        } catch (e: Exception) {
            PasskeyOutcome.FallbackNeeded(e.message ?: "Passkey sign-in unavailable.")
        }
    }

    suspend fun register(activity: Activity, requestJson: String): PasskeyOutcome {
        val manager = CredentialManager.create(activity)
        val request = CreatePublicKeyCredentialRequest(requestJson = requestJson)
        return try {
            val result = manager.createCredential(context = activity, request = request)
            val cred = result as? CreatePublicKeyCredentialResponse
                ?: return PasskeyOutcome.FallbackNeeded("Passkey provider did not return a credential.")
            PasskeyOutcome.Success(cred.registrationResponseJson)
        } catch (_: CreateCredentialCancellationException) {
            PasskeyOutcome.Cancelled
        } catch (e: CreateCredentialException) {
            PasskeyOutcome.FallbackNeeded(e.errorMessage?.toString() ?: e.message ?: "Could not create passkey on this device.")
        } catch (e: Exception) {
            PasskeyOutcome.FallbackNeeded(e.message ?: "Could not create passkey on this device.")
        }
    }
}
