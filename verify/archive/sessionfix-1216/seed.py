import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("INSERT OR IGNORE INTO ai_conversations (id, vault_root, title, created_at, updated_at) VALUES (1, ?, '演练会话', strftime('%s','now'), strftime('%s','now'))", (sys.argv[2],))
conn.execute("INSERT OR IGNORE INTO ai_messages (id, conversation_id, role, content, cites, created_at) VALUES (1, 1, 'user', '演练问题', '[]', strftime('%s','now'))")
conn.commit()
