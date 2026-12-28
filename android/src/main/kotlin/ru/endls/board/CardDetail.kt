package ru.endls.board

import android.net.Uri
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
internal fun CardDetail(card: JSONObject, snapshot: JSONObject, busy: Boolean, api: BoardApi, saveError: String?,
                        close: () -> Unit, save: (String, String, String, String) -> Unit) {
    val scope = rememberCoroutineScope()
    val cardId = card.getString("id")
    val editable = snapshot.optString("role") in setOf("owner", "editor")
    val content = snapshot.getJSONObject("content")
    val columns = content.items("columns")
    val lanes = content.items("lanes")
    val url = "/api/comments?board=" + Uri.encode(snapshot.getString("id")) + "&card=" + Uri.encode(cardId)
    var title by remember(cardId) { mutableStateOf(card.optString("title")) }
    var description by remember(cardId) { mutableStateOf(card.optString("description")) }
    var column by remember(cardId) { mutableStateOf(card.optString("column")) }
    var lane by remember(cardId) { mutableStateOf(card.optString("lane")) }
    var comments by remember(cardId) { mutableStateOf<List<JSONObject>>(emptyList()) }
    var input by remember(cardId) { mutableStateOf("") }
    var loading by remember(cardId) { mutableStateOf(false) }
    var error by remember(cardId) { mutableStateOf<String?>(null) }

    suspend fun load(send: Boolean = false) {
        loading = true
        error = null
        try {
            if (send) {
                api.post(url, JSONObject().put("text", input.trim()))
                input = ""
            }
            comments = api.get("$url&highlight=1").items("comments")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            error = (failure as? ApiFailure)?.message ?: "Не удалось обновить комментарии"
        } finally {
            loading = false
        }
    }

    LaunchedEffect(url) { load() }
    val changed = title != card.optString("title") || description != card.optString("description") ||
        column != card.optString("column") || lane != card.optString("lane")
    AlertDialog(
        onDismissRequest = { if (!busy && !loading) close() },
        title = { Text(if (editable) "Карточка" else title) },
        text = {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                item {
                    if (editable) {
                        OutlinedTextField(title, { title = it.take(300) }, label = { Text("Название") },
                            modifier = Modifier.fillMaxWidth(), singleLine = true)
                        OutlinedTextField(description, { description = it.take(20000) },
                            label = { Text("Описание") }, modifier = Modifier.fillMaxWidth())
                        Choice("Столбец", column, columns) { column = it }
                        if (lanes.size > 1) Choice("Лайн", lane, lanes) { lane = it }
                    } else if (description.isNotBlank()) Text(description)
                }
                item { Text("Комментарии", style = MaterialTheme.typography.titleSmall) }
                items(comments, key = { it.getString("id") }) { comment ->
                    Column {
                        Text(comment.optString("author"), style = MaterialTheme.typography.labelMedium)
                        Text(comment.optString("text"))
                    }
                }
                item {
                    if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                    saveError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    error?.let {
                        Text(it, color = MaterialTheme.colorScheme.error)
                        TextButton(enabled = !loading, onClick = { scope.launch { load() } }) { Text("Обновить") }
                    }
                    if (editable) {
                        OutlinedTextField(input, { input = it.take(20000) }, label = { Text("Комментарий") },
                            modifier = Modifier.fillMaxWidth())
                        TextButton(enabled = !loading && !busy && input.isNotBlank(),
                            onClick = { scope.launch { load(send = true) } }) { Text("Отправить") }
                    }
                }
            }
        },
        confirmButton = {
            if (editable) TextButton(enabled = !busy && !loading && changed && title.isNotBlank(),
                onClick = { save(title.trim(), description, column, lane) }) { Text("Сохранить") }
        },
        dismissButton = { TextButton(enabled = !busy && !loading, onClick = close) { Text("Закрыть") } }
    )
}

@Composable
private fun Choice(label: String, current: String, options: List<JSONObject>, select: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val name = options.firstOrNull { it.getString("id") == current }?.optString("title").orEmpty()
    Box {
        TextButton({ expanded = true }) { Text("$label · ${name.ifBlank { "Без названия" }}") }
        DropdownMenu(expanded, { expanded = false }) {
            options.forEach { option ->
                DropdownMenuItem({ Text(option.optString("title").ifBlank { "Без названия" }) }, {
                    expanded = false
                    select(option.getString("id"))
                })
            }
        }
    }
}
