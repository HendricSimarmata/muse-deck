package com.musedeck.app

import java.net.URI

/**
 * Folder akun + project side chat tersimpan (ala Discord).
 *
 * Modul murni (tanpa Android) supaya aturannya bisa di-unit-test
 * dan sama dengan desktop (src-tauri/src/organize.rs): folder
 * mengelompokkan akun (hapus folder tidak menghapus akun),
 * project berisi side chat {judul, link muse.ai, akun terkait}.
 * Link hanya https://muse.ai — subdomain, kredensial, port
 * lain, dan host mirip (muse.ai.evil.example) ditolak, supaya
 * chat tersimpan tidak pernah jadi jalan memuat halaman asing
 * di dalam akun. Akun terkait yang hilang: chat tetap ada,
 * referensinya dikosongkan, pengguna memilih perbaiki/hapus —
 * tidak pernah dibuka di akun yang salah.
 */

data class AccountFolder(
    val id: String,
    var name: String,
    var collapsed: Boolean = false
)

data class SavedChat(
    val id: String,
    var title: String,
    var url: String,
    /** Kosong = akun terkait sudah hilang. */
    var accountId: String = ""
)

data class Project(
    val id: String,
    var name: String,
    var collapsed: Boolean = false,
    val chats: MutableList<SavedChat> = mutableListOf()
)

const val MAX_FOLDERS = 100
const val MAX_PROJECTS = 100
const val MAX_CHATS_PER_PROJECT = 500
const val MAX_ORG_NAME_CHARS = 80
const val MAX_CHAT_TITLE_CHARS = 120

/** Nama folder/project bersih, atau null bila kosong. */
fun cleanOrgName(raw: String): String? {
    val name = raw.filterNot { it.isISOControl() }
        .trim().take(MAX_ORG_NAME_CHARS)
    return name.ifEmpty { null }
}

fun cleanChatTitle(raw: String): String? {
    val title = raw.filterNot { it.isISOControl() }
        .trim().take(MAX_CHAT_TITLE_CHARS)
    return title.ifEmpty { null }
}

/** Satu-satunya aturan link side chat: https di muse.ai. */
fun isValidMuseChatUrl(raw: String): Boolean {
    val text = raw.trim()
    if (text.isEmpty() || text.length > 2048) return false
    val uri = try {
        URI(text)
    } catch (e: Exception) {
        return false
    }
    return uri.scheme.equals("https", ignoreCase = true) &&
        uri.host.equals("muse.ai", ignoreCase = true) &&
        uri.userInfo == null &&
        (uri.port == -1 || uri.port == 443)
}

private fun validOrgId(id: String): Boolean =
    id.isNotEmpty() && id.length <= 128 &&
        id.all { it.isLetterOrDigit() || it == '-' || it == '_' }

/**
 * Perbaiki data organize dari penyimpanan: id duplikat/rusak
 * dibuang, jumlah dibatasi, nama dibersihkan, chat berlink
 * bukan muse.ai dibuang, referensi akun hilang dikosongkan
 * (chat-nya tetap). Mengembalikan pasangan bersih.
 */
fun sanitizeOrganize(
    folders: List<AccountFolder>,
    projects: List<Project>,
    accountIds: Set<String>
): Pair<List<AccountFolder>, List<Project>> {
    val seen = mutableSetOf<String>()
    val cleanFolders = folders.mapNotNull { folder ->
        val name = cleanOrgName(folder.name)
        if (!validOrgId(folder.id) || !seen.add(folder.id) ||
            name == null
        ) {
            null
        } else {
            folder.copy(name = name)
        }
    }.take(MAX_FOLDERS)
    val cleanProjects = projects.mapNotNull { project ->
        val name = cleanOrgName(project.name)
        if (!validOrgId(project.id) || !seen.add(project.id) ||
            name == null
        ) {
            return@mapNotNull null
        }
        val chats = project.chats.mapNotNull { chat ->
            val title = cleanChatTitle(chat.title)
            if (!validOrgId(chat.id) || !seen.add(chat.id) ||
                title == null || !isValidMuseChatUrl(chat.url)
            ) {
                null
            } else {
                chat.copy(
                    title = title,
                    url = chat.url.trim(),
                    accountId = if (chat.accountId in accountIds) {
                        chat.accountId
                    } else {
                        ""
                    }
                )
            }
        }.take(MAX_CHATS_PER_PROJECT)
        Project(
            project.id, name, project.collapsed,
            chats.toMutableList()
        )
    }.take(MAX_PROJECTS)
    return cleanFolders to cleanProjects
}

/**
 * Badge radar folder: status paling mendesak di dalamnya menang
 * (menunggu > diduga macet > bekerja > selesai).
 */
fun folderAggregateStatus(
    statuses: List<AgentStatus>
): AgentStatus? {
    val rank = mapOf(
        AgentStatus.WAITING_APPROVAL to 0,
        AgentStatus.STUCK_SUSPECTED to 1,
        AgentStatus.WORKING to 2,
        AgentStatus.DONE to 3
    )
    return statuses.filter { it in rank }
        .minByOrNull { rank.getValue(it) }
}

enum class OrgEmptyKind { FOLDER, PROJECT, PROJECTS }

/** Baris daftar hub terpadu: folder, akun, project, chat. */
sealed interface OrgRow {
    data class FolderRow(
        val folder: AccountFolder,
        val count: Int,
        val aggregate: AgentStatus?
    ) : OrgRow

    data object UngroupedRow : OrgRow
    data class AccountRow(
        val account: HubAccount,
        val inFolder: Boolean
    ) : OrgRow

    data object ProjectsHeadRow : OrgRow
    data class ProjectRow(val project: Project) : OrgRow
    data class ChatRow(
        val project: Project,
        val chat: SavedChat
    ) : OrgRow

    data class EmptyRow(
        val kind: OrgEmptyKind,
        val folderId: String? = null
    ) : OrgRow
}

/**
 * Akun yang tampil sesudah cari+filter+urut, sadar folder:
 * pencarian cocok nama/email akun ATAU nama foldernya. Filter
 * chip dan urutan lama tetap berlaku persis.
 */
fun visibleOrgAccounts(
    accounts: List<HubAccount>,
    folders: List<AccountFolder>,
    query: String,
    filter: HubFilter,
    sort: HubSort
): List<HubAccount> {
    val q = query.trim().lowercase()
    val folderName = folders.associate { it.id to it.name }
    return filterHubAccounts(accounts, "", filter, sort).filter {
        q.isEmpty() ||
            it.name.lowercase().contains(q) ||
            it.email.lowercase().contains(q) ||
            (folderName[it.folderId]?.lowercase()?.contains(q)
                ?: false)
    }
}

/**
 * Susun baris hub: folder (urutan tersimpan) + akunnya, akun
 * tanpa folder, lalu seksi Project + chat tersimpan. Mencari
 * membuka lipatan secara visual (keadaan lipat tersimpan tidak
 * diubah) dan mencakup nama folder/project, judul/link chat,
 * dan nama akun terkait. Filter chip menyaring akun saja;
 * project tetap tampil.
 */
fun buildOrgRows(
    accounts: List<HubAccount>,
    folders: List<AccountFolder>,
    projects: List<Project>,
    query: String,
    filter: HubFilter,
    sort: HubSort
): List<OrgRow> {
    val q = query.trim().lowercase()
    val searching = q.isNotEmpty()
    val shown = visibleOrgAccounts(
        accounts, folders, query, filter, sort
    )
    val rows = mutableListOf<OrgRow>()
    val folderIds = folders.map { it.id }.toSet()

    for (folder in folders) {
        val members = accounts.filter { it.folderId == folder.id }
        val visible = shown.filter { it.folderId == folder.id }
        val folderMatches = searching &&
            folder.name.lowercase().contains(q)
        if (searching && !folderMatches && visible.isEmpty()) {
            continue
        }
        if (!searching && filter != HubFilter.ALL &&
            visible.isEmpty()
        ) {
            continue
        }
        rows.add(
            OrgRow.FolderRow(
                folder, members.size,
                folderAggregateStatus(members.map { it.agentStatus })
            )
        )
        if (folder.collapsed && !searching) continue
        visible.forEach {
            rows.add(OrgRow.AccountRow(it, inFolder = true))
        }
        if (visible.isEmpty() && filter == HubFilter.ALL) {
            rows.add(
                OrgRow.EmptyRow(OrgEmptyKind.FOLDER, folder.id)
            )
        }
    }

    val ungrouped = shown.filter { it.folderId !in folderIds }
    if (folders.isNotEmpty() &&
        (ungrouped.isNotEmpty() ||
            (!searching && filter == HubFilter.ALL))
    ) {
        rows.add(OrgRow.UngroupedRow)
    }
    ungrouped.forEach {
        rows.add(OrgRow.AccountRow(it, inFolder = false))
    }

    val accountName = accounts.associate { it.id to it.name }
    val projectRows = mutableListOf<OrgRow>()
    for (project in projects) {
        val projectMatches = searching &&
            project.name.lowercase().contains(q)
        val chats = project.chats.filter { chat ->
            !searching || projectMatches ||
                chat.title.lowercase().contains(q) ||
                chat.url.lowercase().contains(q) ||
                (accountName[chat.accountId]?.lowercase()
                    ?.contains(q) ?: false)
        }
        if (searching && !projectMatches && chats.isEmpty()) {
            continue
        }
        projectRows.add(OrgRow.ProjectRow(project))
        if (project.collapsed && !searching) continue
        chats.forEach {
            projectRows.add(OrgRow.ChatRow(project, it))
        }
        if (chats.isEmpty() && !searching) {
            projectRows.add(OrgRow.EmptyRow(OrgEmptyKind.PROJECT))
        }
    }
    if (!searching || projectRows.isNotEmpty()) {
        rows.add(OrgRow.ProjectsHeadRow)
        rows.addAll(projectRows)
        if (!searching && projects.isEmpty()) {
            rows.add(OrgRow.EmptyRow(OrgEmptyKind.PROJECTS))
        }
    }
    return rows
}
