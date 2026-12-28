import { api } from "../api";
import { fromTrack, type PlayItem } from "../store/player";
import type { Track } from "../types";

/** Everything by the artist of a song, album by album from the oldest, for artist repeat (lined.ts withArtist);
 * null when the library can't be asked now. */
export async function artistSongs(song: PlayItem): Promise<PlayItem[] | null> {
  try {
    return (await api.get<Track[]>(`/api/artists/${song.artistId}/songs`)).map(fromTrack);
  } catch {
    return null;
  }
}
