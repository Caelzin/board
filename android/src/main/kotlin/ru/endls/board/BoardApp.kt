@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package ru.endls.board

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.IntOffset
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID
import kotlin.math.roundToInt

@Composable
internal fun BoardApp(api: BoardApi, callbacks: StateFlow<SignInReturn?>, signIn: () -> Unit,
                      clearSignIn: () -> Unit, browser: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    var session by remember { mutableStateOf<JSONObject?>(null) }
    var board by remember { mutableStateOf<JSONObject?>(null) }
    var selected by rememberSaveable { mutableStateOf("") }
    var inbox by remember { mutableStateOf<JSONObject?>(null) }
    var unread by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(true) }
    var login by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    var selectedCard by remember { mutableStateOf<JSONObject?>(null) }
    var editor by remember { mutableStateOf<Editor?>(null) }
    val notice = remember { SnackbarHostState() }

    suspend fun refresh(id: String = selected) {
        val next = api.get("/api/boards?active=" + Uri.encode(id))
        session = next
        board = next.optJSONObject("board")
        selected = board?.optString("id").orEmpty()
        unread = next.optJSONObject("inbox")?.optInt("unread") ?: 0
        login = false
    }

    suspend fun perform(action: suspend () -> Unit) {
        busy = true
        error = null
        try {
            action()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (failure is ApiFailure && failure.status == 401) {
                session = null
                board = null
                inbox = null
                selectedCard = null
                editor = null
                login = true
            } else {
                val message = if (failure is ApiFailure) failure.message ?: "Не удалось выполнить действие"
                    else "Проверь подключение и повтори попытку"
                if (session == null || editor != null || selectedCard != null) error = message
                else scope.launch { notice.showSnackbar(message) }
            }
        } finally {
            busy = false
        }
    }

    fun run(action: suspend () -> Unit) {
        if (!busy) scope.launch { perform(action) }
    }

    LaunchedEffect(Unit) {
        callbacks.collect { arrival ->
            if (arrival != null) perform {
                api.exchange(arrival.ticket, arrival.verifier)
                clearSignIn()
                refresh()
            } else if (session == null && !login && error == null) perform { refresh() }
        }
    }

    fun read(item: JSONObject) = run {
        val summary = api.post("/api/notifications", JSONObject().put("id", item.getLong("id")))
        unread = summary.optInt("unread")
        item.put("seen", true)
        inbox = inbox?.let { JSONObject(it.toString()) }
    }

    fun openNotification(item: JSONObject) = run {
        val boardId = item.getString("board")
        refresh(boardId)
        val card = board?.takeIf { it.optString("id") == boardId }
            ?.optJSONObject("content")?.items("cards")
            ?.firstOrNull { it.optString("id") == item.optString("card") }
            ?: throw ApiFailure(404, "Карточка больше недоступна")
        if (!item.optBoolean("seen")) {
            unread = api.post("/api/notifications", JSONObject().put("id", item.getLong("id"))).optInt("unread")
        }
        inbox = null
        selectedCard = card
    }

    fun editBoard(change: (JSONObject) -> Unit) = run {
        val current = board ?: return@run
        val content = JSONObject(current.getJSONObject("content").toString())
        change(content)
        val body = JSONObject().put("content", content).put("revision", current.getLong("revision"))
        try {
            api.put("/api/boards/" + Uri.encode(selected), body)
        } catch (failure: ApiFailure) {
            if (failure.status == 409) refresh()
            throw failure
        }
        editor = null
        selectedCard = null
        refresh()
    }

    BackHandler(enabled = inbox != null) { inbox = null }
    Scaffold(
        snackbarHost = { SnackbarHost(notice) },
        topBar = {
            if (session != null) TopAppBar(
                title = { Text(board?.optJSONObject("content")?.optString("title") ?: "Доски", maxLines = 1) },
                navigationIcon = {
                    Box {
                        IconButton({ menu = true }) { Text("☰", Modifier.semantics { contentDescription = "Доски" }) }
                        DropdownMenu(menu, { menu = false }) {
                            session?.items("boards")?.forEach { entry ->
                                DropdownMenuItem({ Text(entry.optString("title")) }, {
                                    menu = false
                                    run { refresh(entry.optString("id")) }
                                }, enabled = !busy)
                            }
                            DropdownMenuItem({ Text("Новая доска") }, {
                                menu = false
                                editor = Editor.Board
                            }, enabled = !busy)
                            DropdownMenuItem({ Text("Открыть в браузере") }, {
                                menu = false
                                browser("$HOME/?board=" + Uri.encode(selected))
                            })
                            DropdownMenuItem({ Text("Выйти") }, {
                                menu = false
                                run {
                                    api.post("/api/logout", JSONObject())
                                    session = null
                                    board = null
                                    login = true
                                }
                            }, enabled = !busy)
                        }
                    }
                },
                actions = {
                    IconButton(enabled = !busy, onClick = { run { refresh() } }) {
                        Text("↻", Modifier.semantics { contentDescription = "Обновить" })
                    }
                    IconButton(enabled = !busy, onClick = {
                        run { inbox = api.get("/api/notifications").also { unread = it.optInt("unread") } }
                    }) {
                        BadgedBox(badge = { if (unread > 0) Badge { Text(unread.coerceAtMost(99).toString()) } }) {
                            Icon(painterResource(R.drawable.ic_bell), contentDescription = "Уведомления")
                        }
                    }
                }
            )
        }
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            val entries = inbox
            val current = board
            when {
                entries != null -> Inbox(entries, busy, { inbox = null }, ::read, ::openNotification,
                    readAll = {
                        val newest = entries.items("items").firstOrNull()
                        if (newest != null) run {
                            api.post("/api/notifications", JSONObject().put("through", newest.getLong("id")))
                            inbox = api.get("/api/notifications").also { unread = it.optInt("unread") }
                        }
                    },
                    more = {
                        val oldest = entries.items("items").lastOrNull()
                        if (oldest != null) run {
                            val page = api.get("/api/notifications?before=" + oldest.getLong("id"))
                            val items = entries.getJSONArray("items")
                            page.items("items").forEach { items.put(it) }
                            inbox = JSONObject(entries.toString()).put("more", page.optBoolean("more"))
                        }
                    })
                current != null -> BoardView(current, busy, { selectedCard = it }, { editor = it })
                session != null -> Button(onClick = { editor = Editor.Board }, enabled = !busy,
                    modifier = Modifier.align(Alignment.Center)) { Text("Создать доску") }
                else -> Column(Modifier.align(Alignment.Center).padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("Доски", style = MaterialTheme.typography.headlineMedium)
                    error?.let { Text(it, Modifier.padding(vertical = 12.dp)) }
                    if (login || error != null) {
                        Button(enabled = !busy, onClick = {
                            runCatching { signIn() }.onFailure { error = "Не удалось открыть браузер" }
                        }) { Text("Войти через Endls") }
                        if (error != null) TextButton(enabled = !busy, onClick = { run { refresh() } }) {
                            Text("Повторить")
                        }
                    }
                }
            }
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth().align(Alignment.TopCenter))
        }
    }
    selectedCard?.let { card ->
        val snapshot = board
        if (snapshot != null) CardDetail(
            card, snapshot, busy, api, error, { selectedCard = null; error = null },
            save = { title, description, column, lane ->
                editBoard { content ->
                    val target = content.items("cards").firstOrNull { it.getString("id") == card.getString("id") }
                        ?: throw ApiFailure(404, "Карточка больше недоступна")
                    target.put("title", title).put("description", description).put("column", column).put("lane", lane)
                }
            }
        )
    }
    editor?.let { draft ->
        var title by remember(draft) { mutableStateOf("") }
        fun submit() {
            val name = title.trim()
            if (busy || name.isEmpty()) return
            if (draft == Editor.Board) run {
                val created = api.post("/api/boards", JSONObject().put("title", name))
                editor = null
                refresh(created.getString("id"))
            } else editBoard { content ->
                val entry = JSONObject().put("id", UUID.randomUUID().toString()).put("title", name)
                when (draft) {
                    Editor.Board -> Unit
                    Editor.Column -> content.getJSONArray("columns").put(entry)
                    Editor.Lane -> content.getJSONArray("lanes").put(entry)
                    is Editor.Card -> content.getJSONArray("cards")
                        .put(entry.put("column", draft.column).put("lane", draft.lane).put("description", ""))
                }
            }
        }
        val createsCard = draft is Editor.Card
        AlertDialog(
            onDismissRequest = { if (!busy) { editor = null; error = null } },
            title = { Text(draft.label) },
            text = {
                Column {
                    CreationTitleField(title, { title = if (draft == Editor.Lane) it else it.take(300) },
                        submitOnEnter = if (createsCard) ::submit else null)
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            },
            confirmButton = {
                TextButton(enabled = !busy && title.isNotBlank(), onClick = ::submit) { Text("Добавить") }
            },
            dismissButton = { TextButton(enabled = !busy, onClick = { editor = null; error = null }) { Text("Отмена") } }
        )
    }
}

@Composable
internal fun CreationTitleField(title: String, onTitleChange: (String) -> Unit, submitOnEnter: (() -> Unit)?) {
    val enter = if (submitOnEnter != null) Modifier.onPreviewKeyEvent { event ->
        if (event.key != Key.Enter && event.key != Key.NumPadEnter) return@onPreviewKeyEvent false
        if (event.type == KeyEventType.KeyUp) submitOnEnter()
        true
    } else Modifier
    OutlinedTextField(
        title, onTitleChange, modifier = enter, label = { Text("Название") }, singleLine = true,
        keyboardOptions = KeyboardOptions(imeAction = if (submitOnEnter != null) ImeAction.Done else ImeAction.Default),
        keyboardActions = if (submitOnEnter != null) KeyboardActions(onDone = { submitOnEnter() }) else KeyboardActions.Default
    )
}

private sealed class Editor(val label: String) {
    data object Board : Editor("Новая доска")
    data object Column : Editor("Новый столбец")
    data object Lane : Editor("Новый лайн")
    data class Card(val column: String, val lane: String) : Editor("Новая карточка")
}

@Composable
private fun BoardView(board: JSONObject, busy: Boolean, open: (JSONObject) -> Unit, edit: (Editor) -> Unit) {
    val content = board.getJSONObject("content")
    val columns = content.items("columns")
    val lanes = content.items("lanes")
    val cards = content.items("cards")
    val editable = board.optString("role") in setOf("owner", "editor")
    val width = 228.dp
    LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(12.dp)) {
        items(lanes, key = { it.getString("id") }) { lane ->
            val laneId = lane.getString("id")
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(lane.optString("title"), style = MaterialTheme.typography.labelLarge)
                if (editable && lane === lanes.first()) CompactPlus("Добавить столбец", !busy) { edit(Editor.Column) }
            }
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(columns, key = { it.getString("id") }) { column ->
                    val id = column.getString("id")
                    Column(Modifier.width(width).background(MaterialTheme.colorScheme.surfaceContainerLow).padding(8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(column.optString("title"), fontWeight = FontWeight.SemiBold)
                        cards.filter { it.optString("lane").ifEmpty { lanes.first().getString("id") } == laneId &&
                            it.optString("column") == id }.forEach { card ->
                            Card(onClick = { open(card) }, modifier = Modifier.fillMaxWidth()) {
                                Text(card.optString("title"), Modifier.padding(12.dp))
                            }
                        }
                        if (editable) TextButton(enabled = !busy, onClick = { edit(Editor.Card(id, laneId)) }) {
                            Text("＋ Карточка")
                        }
                    }
                }
            }
        }
        if (editable) item { TextButton(enabled = !busy, onClick = { edit(Editor.Lane) }) { Text("＋ Лайн") } }
    }
}

@Composable
private fun CompactPlus(label: String, enabled: Boolean, action: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val focusRing = if (focused && enabled) {
        Modifier.border(1.dp, MaterialTheme.colorScheme.primary, RoundedCornerShape(6.dp))
    } else Modifier
    Box(
        Modifier.size(28.dp)
            .then(focusRing)
            .onFocusChanged { focused = it.isFocused }
            .semantics { contentDescription = label }
            .clickable(enabled = enabled, role = Role.Button, onClick = action),
        contentAlignment = Alignment.Center
    ) {
        Text("+", Modifier.clearAndSetSemantics {},
            color = if (enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Inbox(data: JSONObject, busy: Boolean, close: () -> Unit, read: (JSONObject) -> Unit,
                  open: (JSONObject) -> Unit, readAll: () -> Unit, more: () -> Unit) {
    val rows = data.items("items")
    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Уведомления", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            if (rows.any { !it.optBoolean("seen") }) TextButton(enabled = !busy, onClick = readAll) {
                Text("Прочитать все")
            }
            IconButton(close) { Text("×", Modifier.semantics { contentDescription = "Закрыть уведомления" }) }
        }
        LazyColumn {
            if (rows.isEmpty()) item { Text("Уведомлений пока нет", Modifier.padding(16.dp)) }
            items(rows, key = { it.getLong("id") }) { item ->
                InboxRow(item, busy, { read(item) }, { open(item) })
                HorizontalDivider()
            }
            if (data.optBoolean("more")) item { TextButton(enabled = !busy, onClick = more) { Text("Показать ещё") } }
        }
    }
}

@Composable
internal fun InboxRow(item: JSONObject, busy: Boolean, read: () -> Unit, open: () -> Unit) {
    val seen = item.optBoolean("seen")
    val canRead = !seen && !busy
    val cap = with(LocalDensity.current) { 96.dp.toPx() }
    val onRead by rememberUpdatedState(read)
    var displacement by remember { mutableFloatStateOf(0f) }
    var dragging by remember { mutableStateOf(false) }
    var armed by remember { mutableStateOf(false) }
    val offset by animateFloatAsState(displacement, if (dragging) snap() else tween(160), label = "Swipe offset")
    val gesture = if (canRead) Modifier.pointerInput(cap) {
        val threshold = minOf(size.width * .32f, cap)
        fun reset() {
            dragging = false
            armed = false
            displacement = 0f
        }
        try {
            detectHorizontalDragGestures(
                onDragStart = { dragging = true },
                onDragCancel = ::reset,
                onDragEnd = {
                    if (armed) onRead()
                    reset()
                }
            ) { _, delta ->
                displacement = (displacement + delta).coerceIn(-size.width * .65f, 0f)
                armed = -displacement >= threshold
            }
        } finally {
            reset()
        }
    } else Modifier
    Box(Modifier.fillMaxWidth().clipToBounds().then(gesture)) {
        Box(Modifier.matchParentSize().background(if (armed) Color(0xFF295840) else Color(0xFF527B63))
            .padding(end = 20.dp), contentAlignment = Alignment.CenterEnd) { Text("✓", color = Color.White) }
        Column(Modifier.offset { IntOffset(offset.roundToInt(), 0) }.fillMaxWidth()
            .background(if (seen) MaterialTheme.colorScheme.surface else Color(0xFFEAF4E9))
            .clickable(enabled = !busy, onClick = open)
            .semantics {
                if (canRead) customActions = listOf(CustomAccessibilityAction("Отметить прочитанным") {
                    onRead()
                    true
                })
            }.padding(16.dp)) {
            Text(item.optString("actor"), style = MaterialTheme.typography.labelMedium)
            Text(item.optString("cardTitle"), fontWeight = if (seen) FontWeight.Normal else FontWeight.SemiBold)
            Text(item.optString("boardTitle"), style = MaterialTheme.typography.labelMedium)
        }
    }
}
