package com.musedeck.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OrganizeTest {
    private fun account(
        id: String,
        name: String,
        folderId: String? = null,
        sleeping: Boolean = false,
        status: AgentStatus = AgentStatus.IDLE
    ) = HubAccount(
        id = id, name = name, email = "", pinned = false,
        sleeping = sleeping, lastActiveMs = 0L,
        sessionStatus = SessionStatus.MUSE_LOADED,
        agentStatus = status, manualIndex = id.hashCode(),
        folderId = folderId
    )

    @Test
    fun museChatUrlRuleIsStrict() {
        assertTrue(isValidMuseChatUrl("https://muse.ai/chat/abc"))
        assertTrue(isValidMuseChatUrl(" https://muse.ai/ "))
        for (bad in listOf(
            "http://muse.ai/chat/abc",
            "https://www.muse.ai/chat/abc",
            "https://api.muse.ai/chat/abc",
            "https://muse.ai.evil.example/chat",
            "https://evil.example/?next=muse.ai",
            "https://user:pass@muse.ai/chat",
            "https://muse.ai:8443/chat",
            "javascript:alert(1)",
            "muse.ai/chat/abc",
            ""
        )) {
            assertFalse("accepted $bad", isValidMuseChatUrl(bad))
        }
    }

    @Test
    fun sanitizeRepairsReferencesAndDropsDamage() {
        val folders = listOf(
            AccountFolder("f1", "  Work  "),
            AccountFolder("f1", "Dupe"),
            AccountFolder("../evil", "Traversal"),
            AccountFolder("f2", "   ")
        )
        val projects = listOf(
            Project(
                "p1", "Launch", collapsed = true,
                chats = mutableListOf(
                    SavedChat("c1", "A", "https://muse.ai/chat/1", "a1"),
                    SavedChat("c2", "B", "https://evil.example/", "a1"),
                    SavedChat("c3", "C", "https://muse.ai/chat/3", "gone"),
                    SavedChat("c1", "D", "https://muse.ai/chat/4", "a1")
                )
            )
        )
        val (cleanFolders, cleanProjects) =
            sanitizeOrganize(folders, projects, setOf("a1"))
        assertEquals(1, cleanFolders.size)
        assertEquals("Work", cleanFolders[0].name)
        val chats = cleanProjects[0].chats
        assertEquals(listOf("c1", "c3"), chats.map { it.id })
        assertEquals("a1", chats[0].accountId)
        assertEquals("", chats[1].accountId)
    }

    @Test
    fun folderAggregatePicksMostUrgent() {
        assertEquals(
            AgentStatus.WAITING_APPROVAL,
            folderAggregateStatus(
                listOf(
                    AgentStatus.DONE, AgentStatus.WORKING,
                    AgentStatus.WAITING_APPROVAL
                )
            )
        )
        assertEquals(
            AgentStatus.STUCK_SUSPECTED,
            folderAggregateStatus(
                listOf(AgentStatus.WORKING, AgentStatus.STUCK_SUSPECTED)
            )
        )
        assertNull(
            folderAggregateStatus(
                listOf(AgentStatus.IDLE, AgentStatus.SLEEPING)
            )
        )
    }

    @Test
    fun rowsGroupSearchAndCollapse() {
        val folder = AccountFolder("f1", "Work", collapsed = true)
        val project = Project(
            "p1", "Launch",
            chats = mutableListOf(
                SavedChat("c1", "Plan", "https://muse.ai/chat/1", "a1")
            )
        )
        val accounts = listOf(
            account("a1", "Alpha", folderId = "f1"),
            account("a2", "Beta")
        )
        // Collapsed folder hides its account; project + chat show.
        val rows = buildOrgRows(
            accounts, listOf(folder), listOf(project),
            "", HubFilter.ALL, HubSort.NAME_ASC
        )
        assertTrue(rows.any { it is OrgRow.FolderRow })
        assertFalse(
            rows.any {
                it is OrgRow.AccountRow && it.account.id == "a1"
            }
        )
        assertTrue(rows.any { it is OrgRow.ChatRow })
        // Search by folder name reveals the collapsed account.
        val byFolder = buildOrgRows(
            accounts, listOf(folder), listOf(project),
            "work", HubFilter.ALL, HubSort.NAME_ASC
        )
        assertTrue(
            byFolder.any {
                it is OrgRow.AccountRow && it.account.id == "a1"
            }
        )
        // Search by chat title finds the chat, not other accounts.
        val byChat = buildOrgRows(
            accounts, listOf(folder), listOf(project),
            "plan", HubFilter.ALL, HubSort.NAME_ASC
        )
        assertTrue(byChat.any { it is OrgRow.ChatRow })
        assertFalse(byChat.any { it is OrgRow.AccountRow })
        // Filter chips still filter accounts inside folders.
        val sleeping = buildOrgRows(
            accounts, listOf(folder.copy(collapsed = false)),
            listOf(project), "", HubFilter.SLEEPING,
            HubSort.NAME_ASC
        )
        assertFalse(sleeping.any { it is OrgRow.AccountRow })
        assertTrue(sleeping.any { it is OrgRow.ProjectRow })
    }

    @Test
    fun namesAreCleanedAndCapped() {
        assertEquals("Work", cleanOrgName("  Work\t"))
        assertNull(cleanOrgName("   "))
        assertEquals(80, cleanOrgName("x".repeat(200))!!.length)
        assertNull(cleanChatTitle(""))
    }
}
