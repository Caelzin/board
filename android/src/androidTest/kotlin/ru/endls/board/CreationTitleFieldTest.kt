package ru.endls.board

import android.content.Intent
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.inputmethod.EditorInfo
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class CreationTitleFieldTest {
    @Test fun physicalEnterAndImeDoneEachSubmitOnce() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val intent = Intent(instrumentation.targetContext, ComponentActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val activity = instrumentation.startActivitySync(intent) as ComponentActivity
        try {
            val submissions = AtomicInteger()
            val measured = CountDownLatch(1)
            var field = Rect.Zero
            instrumentation.runOnMainSync {
                activity.setContent {
                    MaterialTheme {
                        Box(Modifier.onGloballyPositioned {
                            field = it.boundsInWindow()
                            if (!field.isEmpty) measured.countDown()
                        }) {
                            CreationTitleField("Карточка", {}) { submissions.incrementAndGet() }
                        }
                    }
                }
            }
            assertTrue("Creation title field was laid out", measured.await(15, TimeUnit.SECONDS))
            instrumentation.runOnMainSync {
                val now = SystemClock.uptimeMillis()
                for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                    val touch = MotionEvent.obtain(now, now, action, field.center.x, field.center.y, 0)
                    try { activity.dispatchTouchEvent(touch) } finally { touch.recycle() }
                }
            }
            instrumentation.waitForIdleSync()
            instrumentation.runOnMainSync {
                activity.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
                assertEquals(0, submissions.get())
                activity.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
                assertEquals(1, submissions.get())
                activity.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_NUMPAD_ENTER))
                activity.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_NUMPAD_ENTER))
                assertEquals(2, submissions.get())
                val editorInfo = EditorInfo()
                val connection = checkNotNull(activity.currentFocus?.onCreateInputConnection(editorInfo))
                assertEquals(EditorInfo.IME_ACTION_DONE, editorInfo.imeOptions and EditorInfo.IME_MASK_ACTION)
                assertTrue(connection.performEditorAction(EditorInfo.IME_ACTION_DONE))
            }
            instrumentation.waitForIdleSync()
            assertEquals(3, submissions.get())
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
