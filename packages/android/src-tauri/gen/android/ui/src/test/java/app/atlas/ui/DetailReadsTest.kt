package app.atlas.ui

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DetailReadsTest {
    private val format = Format("America/New_York", "2026-12-24")

    @Test fun `incoming links keep their source and a reciprocal pair keeps both labels once`() {
        val links = json.decodeFromString<NodeLinks>("""
            {"outgoing":[{"link":{"id":"out","fromNode":"a","toKind":"node","toRef":"b","label":"parts"},
              "target":{"id":"b","title":"Pump","kind":"item","areaId":"g","areaTitle":"Garden"}}],
             "incoming":[{"link":{"id":"back","fromNode":"b","toKind":"node","toRef":"a","label":"repair"},
              "source":{"id":"b","title":"Pump","kind":"item","areaId":"g","areaTitle":"Garden"}},
              {"link":{"id":"in","fromNode":"c","toKind":"node","toRef":"a"},
              "source":{"id":"c","title":"Water","kind":"area","areaId":"c","areaTitle":"Water"}}]}
        """)
        val lines = links.lines()
        assertEquals(listOf("Linked both ways", "Linked from"), lines.map { it.direction })
        assertEquals(listOf("b", "c"), lines.map { it.target?.id })
        assertEquals("Pump · parts · repair", lines.first().label)
    }

    @Test fun `all changed words survive grouping and clearing notes, including long edits`() {
        val long = "Seed order\n".repeat(9000)
        val event = ItemEvent(1, "2026-12-24T00:00:00Z", "user", opId = "edit", op = "node.edit", entity = "nodes", entityId = "a",
            before = buildJsonObject { put("title", "Old"); put("body", long) }, after = buildJsonObject { put("title", "New") })
        val edits = listOf(WordingEdit("Title", "Old", "New"), WordingEdit("Notes", long, null))
        assertEquals(edits, historyOf(listOf(event), emptyMap(), format).single().edits)
        val batch = listOf(event.copy(batchId = "batch"))
        val older = event.copy(seq = 0, opId = "earlier")
        assertTrue(historyOf(batch + older, emptyMap(), format).isEmpty())
        val read = ItemBatchRead(ItemBatch("agent:robin", summary = "Updates", startedAt = event.at, undoneAt = event.at),
            batch + event.copy(opId = "another"), emptyMap())
        val line = historyOf(batch + older, mapOf("batch" to read), format).first()
        assertEquals("robin · 2 changes", line.title)
        assertTrue(line.by.startsWith("Updates · "))
        assertTrue(line.undone)
        assertEquals(edits, line.changes.first().edits)
        assertTrue(wordingEdits(event.copy(before = null)).isEmpty())
        assertTrue(wordingEdits(event.copy(after = event.before)).isEmpty())
    }

    @Test fun `stored fields use their labels and only the owner's changed words appear`() {
        val events = json.decodeFromString<List<ItemEvent>>("""
            [{"seq":1,"at":"2026-12-24T12:00:00Z","opId":"edit","actor":"user","op":"node.edit","entity":"nodes","entityId":"a",
              "before":{"fields":"{\"url\":\"old\",\"waitingOn\":\"the plumber\",\"knownFrom\":\"School\",\"value\":1,\"wasTopic\":true}"},
              "after":{"fields":"{\"url\":\"new\",\"knownFrom\":\"School\",\"value\":2,\"birthday\":\"2027-03-04\"}"}},
             {"seq":2,"at":"2026-12-24T12:00:00Z","opId":"edit","actor":"user","op":"node.edit","entity":"links","entityId":"b",
              "before":{"label":"Pump"},"after":{"label":"Valve"}}]
        """)
        val edits = historyOf(events, emptyMap(), format).single().edits
        assertEquals(listOf(WordingEdit("Link", "Pump", "Valve"),
            WordingEdit("URL", "old", "new"), WordingEdit("Waiting on", "the plumber", null), WordingEdit("Value", "1", "2"),
            WordingEdit("Birthday", null, "2027-03-04")), edits)
        assertTrue(wordingEdits(events.last().copy(entity = "thoughts")).isEmpty())
    }

    @Test fun `an area or topic offers only populated fields in the former type's order`() {
        val fields = buildJsonObject {
            put("promotedFromType", "person")
            put("wasTopic", true)
            put("wasArea", true)
            put("waitingOn", "rain")
            put("promotedFromTopic", "garden")
            put("knownFrom", "Seed exchange")
            put("contact", "")
            put("birthday", "1992-05-08")
            put("other", "Spare key")
        }
        for (kind in listOf("topic", "area")) {
            val node = Node("a", kind, "Romy", "g", "Garden", fields = fields)
            assertEquals(listOf(ItemField("birthday", "Birthday", true, "1992-05-08"),
                ItemField("knownFrom", "How you know them", false, "Seed exchange"),
                ItemField("other", "other", false, "Spare key")), fieldsOf(node))
        }
    }

    @Test fun `topic sources and retained fields use local days and the rhythm label without repeating the waiting summary`() {
        val sources = json.decodeFromString<NodeSources>("""
            {"thoughts":[],"history":[],"routineLog":[{"doneAt":"2026-12-24T12:00:00Z"},{"doneAt":"2026-12-24T01:00:00Z"}]}
        """)
        assertEquals(listOf("Thu, Dec 24", "Wed, Dec 23"), format.logDays(sources.routineLog))
        val fields = buildJsonObject { put("waitingOn", "rain"); put("birthday", "2027-03-04"); put("rhythm", "every-two-weeks") }
        assertEquals(listOf("Birthday" to "Thu, Mar 4, 2027", "Rhythm" to "Every two weeks"), format.keptFields(fields, topic = true))
    }

    @Test fun `merge detail keeps the former title on its own events and pairs each dropped link label with its source`() {
        val state = mergeRecord()
        assertEquals(listOf("Merged", "Scheduled", "Created\nBefore merge · “Two-way tap”"), state.history.map { it.title })
        val old = state.merged.single()
        assertEquals(listOf("Link to", "Link from", "Link to"), old.droppedLinks.map { it.direction })
        assertEquals(listOf("Outdoor tap" to "Check the thread size.", "Tool shed" to "Spare washers",
            "https://example.org/taps" to "Brass fittings"), old.droppedLinks.map { (it.target?.title ?: it.ref) to it.label })
    }

    @Test fun `a batch that changed both nodes names the former one on the right operation even after redirection`() {
        val old = Node("old", "item", "Tap", "g", "Garden")
        val own = old.copy(id = "new", title = "Splitter")
        val event = ItemEvent(1, "2026-12-14T15:00:00Z", "agent:robin", batchId = "batch", opId = "one",
            op = "node.archive", entity = "nodes", entityId = old.id, formerNodeId = old.id)
        val both = listOf(event, event.copy(seq = 2, opId = "two", entityId = own.id, formerNodeId = null))
        val batch = ItemBatchRead(ItemBatch(event.actor, summary = "Put away", startedAt = event.at),
            both.map { it.copy(formerNodeId = null) }, mapOf(old.id to own, own.id to own))
        val line = historyOf(both, mapOf("batch" to batch), format, listOf(MergedNode(old))).single()
        assertTrue(line.by.contains("Before merge · “Tap”"))
        assertTrue(line.changes.first().title.contains("Before merge · “Tap”"))
        assertTrue(!line.changes.first().title.contains(own.title))
        assertEquals("Archived: “Splitter”", line.changes.last().title)
    }

    @Test fun `a former routine keeps each local day, list names and every merged field`() {
        val detail = json.decodeFromString<ItemDetail>("""
            {"node":{"id":"a","title":"Water","kind":"item","areaId":"g","areaTitle":"Garden","itemType":"task"},
             "links":{},"history":[],"thoughts":[],
             "lists":[{"list":{"title":"Errands"},"entry":{"nodeId":"a","note":"Take the hose"}},
                      {"list":{"title":"Do next"},"entry":{"nodeId":"a","note":"pulled forward"}}],
             "routineLog":[{"doneAt":"2026-12-24T01:00:00Z"},{"doneAt":"2026-12-24T00:00:00Z"}],
             "mergedFrom":[{"node":{"id":"b","kind":"item","title":"Hose","areaId":"g","areaTitle":"Garden",
               "itemType":"link","body":"Ask first","windowKind":"someday","deadline":"2026-12-24",
               "fields":{"url":"https://example.org","custom":"extra"}}}]}
        """)
        val context = RowContext(format, emptyMap(), emptyMap(), emptySet())
        val state = (itemOf(detail, emptyList(), emptyMap(), context, null) as ItemShown.Item).state
        assertEquals(listOf("Wed, Dec 23", "Wed, Dec 23"), state.routineLog)
        assertEquals(listOf("Errands", "Do next"), state.lists)
        assertEquals(MergedLine("Hose", "link", null, listOf("URL" to "https://example.org", "custom" to "extra"),
            "Ask first", "Someday", "Thu, Dec 24"), state.merged.single())
    }
}

/** The same decoded detail drives the assertions and the phone pictures. */
internal fun mergeRecord(): ItemState {
    val detail = json.decodeFromString<ItemDetail>("""
        {"node":{"id":"a","title":"Buy a hose splitter","kind":"item","areaId":"g","areaTitle":"Garden",
          "topicId":"buy","topicTitle":"To buy","itemType":"task","status":"open"},
         "links":{},"thoughts":[],"lists":[],
         "history":[
          {"seq":1,"at":"2026-12-14T15:00:00Z","actor":"user","opId":"create","op":"node.create",
           "entity":"nodes","entityId":"b","formerNodeId":"b"},
          {"seq":2,"at":"2026-12-15T18:00:00Z","actor":"user","opId":"plan","op":"node.window.set","entity":"nodes","entityId":"a"},
          {"seq":3,"at":"2026-12-18T18:00:00Z","actor":"user","opId":"merge","op":"node.merge","entity":"nodes","entityId":"a"}],
         "mergedFrom":[{"node":{"id":"b","kind":"item","title":"Two-way tap","areaId":"g","areaTitle":"Garden","itemType":"task"},
          "mergedAt":"2026-12-18T18:00:00Z",
          "droppedLinks":[
           {"link":{"id":"out","fromNode":"b","toKind":"node","toRef":"tap","label":"Check the thread size."},
            "other":{"id":"tap","kind":"item","title":"Outdoor tap","areaId":"g","areaTitle":"Garden"}},
           {"link":{"id":"in","fromNode":"shed","toKind":"node","toRef":"b","label":"Spare washers"},
            "other":{"id":"shed","kind":"item","title":"Tool shed","areaId":"g","areaTitle":"Garden"}},
           {"link":{"id":"url","fromNode":"b","toKind":"url","toRef":"https://example.org/taps","label":"Brass fittings"},"other":null}]}]}
    """)
    val context = RowContext(Format("America/New_York", "2026-12-24"), emptyMap(), emptyMap(), emptySet())
    return (itemOf(detail, emptyList(), emptyMap(), context, null) as ItemShown.Item).state.copy(historyOpen = true)
}
