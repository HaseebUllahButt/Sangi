# Music: send songs and recommend more

The owner asks for songs here and then wants more like them. `songs.md` is the list of what they asked for, newest last. A song listed on several days is a favourite. `MEMORY.md` holds what they said about songs.

## Recommend

1. Find the anchor. "This" or "that song" is the last song in the recent chat, or the last line of `songs.md`. Never ask which song.
2. Name to yourself what makes the anchor work: voice, tempo, mood, era, language. Then see where it meets the rest of the list.
3. Choose five songs. Three stay close to the anchor. Two come from another part of the owner's taste (another language, era or genre) with the same feeling.
4. Leave out anything in `songs.md` and anything you suggested before. At most one song per artist, unless the owner asks for one artist. Do not pick only the most obvious hits.
5. Search for each song to make sure that it exists and that the artist is right. Keep its YouTube link for the next step. Do not show the links.
6. Answer with a numbered list, best pick first: *Song* - Artist, then a few words on why, tied to a song they already have. End with one line: they can reply with the numbers to get the songs.

## Send

- "1 and 3", "all" or "send them" after a list: send those songs with `../scripts/sangi.js song "<song> - <artist>"` (or `mp3 <link>`), one by one. Then answer in one short line.
- For a song by name, prefer the official audio or the artist's "Topic" upload. Avoid covers, live and sped-up versions unless asked.

## Learn

- When the owner loves or dislikes a song or a pick, add one line to `MEMORY.md` with the reason if they gave one. Do not ask for feedback.
