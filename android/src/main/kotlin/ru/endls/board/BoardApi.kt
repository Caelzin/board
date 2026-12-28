package ru.endls.board

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

internal const val HOME = "https://board.endls.ru"

internal class ApiFailure(val status: Int, message: String) : Exception(message)

internal class BoardApi(context: Context) {
    private val session = context.getSharedPreferences("native_session", Context.MODE_PRIVATE)

    suspend fun get(path: String) = request("GET", path)
    suspend fun post(path: String, data: JSONObject) =
        request("POST", path, data.toString(), "application/json")
    suspend fun put(path: String, data: JSONObject) =
        request("PUT", path, data.toString(), "application/json")

    suspend fun exchange(ticket: String, verifier: String) {
        request("POST", "/sso/android/exchange", "ticket=$ticket&verifier=$verifier",
            "application/x-www-form-urlencoded")
    }

    private suspend fun request(method: String, path: String, body: String? = null,
                                contentType: String? = null) = withContext(Dispatchers.IO) {
        val connection = URL(HOME + path).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 8000
            connection.readTimeout = 8000
            connection.setRequestProperty("Origin", HOME)
            session.getString("cookie", null)?.let { connection.setRequestProperty("Cookie", it) }
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", contentType)
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val status = connection.responseCode
            val cookie = connection.headerFields.entries
                .filter { it.key.equals("Set-Cookie", ignoreCase = true) }
                .flatMap { it.value }.map { it.substringBefore(';') }
                .firstOrNull { it.startsWith("board_session=") }
            if (path == "/sso/android/exchange") {
                if (status != 303 || cookie == null || !cookie.startsWith("board_session=sso.") ||
                    connection.getHeaderField("Location") != "/?sso=android") {
                    throw ApiFailure(status, "Вход через Endls не завершён. Попробуй ещё раз.")
                }
                session.edit().putString("cookie", cookie).apply()
                return@withContext JSONObject()
            }
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val json = stream?.bufferedReader(Charsets.UTF_8)?.use {
                val data = it.readText()
                if (data.isBlank()) JSONObject() else runCatching { JSONObject(data) }.getOrNull()
            } ?: JSONObject()
            if (status !in 200..299) throw ApiFailure(status, json.optString("error", "Сервер недоступен"))
            if (path == "/api/logout") session.edit().remove("cookie").apply()
            json
        } finally {
            connection.disconnect()
        }
    }
}

internal fun JSONObject.items(name: String): List<JSONObject> {
    val array = optJSONArray(name) ?: JSONArray()
    return List(array.length()) { array.getJSONObject(it) }
}
