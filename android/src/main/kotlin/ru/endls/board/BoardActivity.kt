package ru.endls.board

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color
import kotlinx.coroutines.flow.MutableStateFlow
import java.security.MessageDigest
import java.security.SecureRandom

class BoardActivity : ComponentActivity() {
    private val callbacks = MutableStateFlow<SignInReturn?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        acceptSignIn(intent)
        val api = BoardApi(this)
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = Color(0xFF295840))) {
                BoardApp(api, callbacks, ::beginSignIn, ::clearSignIn, ::openBrowser)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        acceptSignIn(intent)
    }

    private fun beginSignIn() {
        val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val verifier = Base64.encodeToString(bytes, Base64.NO_PADDING or Base64.NO_WRAP or Base64.URL_SAFE)
        val challenge = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))
            .joinToString("") { "%02x".format(it) }
        getPreferences(MODE_PRIVATE).edit().putString("sso_verifier", verifier)
            .putLong("sso_until", System.currentTimeMillis() + 420000).apply()
        openBrowser("$HOME/sso/android/start?challenge=$challenge")
    }

    private fun acceptSignIn(intent: Intent) {
        val url = intent.data ?: return
        if (intent.action != Intent.ACTION_VIEW || url.scheme != "https" ||
            url.host != "board.endls.ru" || url.port !in listOf(-1, 443) ||
            url.path != "/sso/android/return") return
        val store = getPreferences(MODE_PRIVATE)
        val ticket = url.getQueryParameter("ticket").orEmpty()
        val verifier = store.getString("sso_verifier", "").orEmpty()
        val token = Regex("[A-Za-z0-9_-]{43}")
        if (token.matches(ticket) && token.matches(verifier) &&
            store.getLong("sso_until", 0) > System.currentTimeMillis()) {
            callbacks.value = SignInReturn(ticket, verifier)
        }
    }

    private fun clearSignIn() {
        callbacks.value = null
        getPreferences(MODE_PRIVATE).edit().remove("sso_verifier").remove("sso_until").apply()
    }

    private fun openBrowser(url: String) {
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
    }
}

internal data class SignInReturn(val ticket: String, val verifier: String)
