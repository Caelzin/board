package ru.endls.board

import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTouchInput
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class InboxTest {
    @get:Rule val compose = createComposeRule()

    @Test fun swipeMarksReadOnlyWhenReleasedPastThreshold() {
        var reads = 0
        val data = JSONObject("""{"items":[{"id":17,"seen":false,"cardTitle":"Карточка"}]}""")
        compose.setContent {
            MaterialTheme {
                Inbox(data, false, {}, { reads++ }, {}, {}, {})
            }
        }
        val row = compose.onNodeWithText("Карточка")
        row.performTouchInput {
            down(Offset(width * .85f, centerY))
            moveTo(Offset(width * .78f, centerY))
            up()
        }
        compose.runOnIdle { assertEquals(0, reads) }
        row.performTouchInput {
            down(Offset(width * .85f, centerY))
            moveTo(Offset(width * .12f, centerY))
            cancel()
        }
        compose.runOnIdle { assertEquals(0, reads) }
        row.performTouchInput {
            down(Offset(width * .85f, centerY))
            moveTo(Offset(width * .12f, centerY))
        }
        compose.runOnIdle { assertEquals(0, reads) }
        row.performTouchInput { up() }
        compose.runOnIdle { assertEquals(1, reads) }
    }
}
