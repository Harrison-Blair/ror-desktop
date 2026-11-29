import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { errorMessage } from "@/lib/errorMessage";
import { getWorld, listPeople, type People, type World } from "@/lib/peopleApi";

// The characters and the world, as loaded. A part that failed to load has
// its error instead; both are undefined until the first load ends.
export type PeopleData = {
  people?: People;
  peopleError?: string;
  world?: World;
  worldError?: string;
  // Goes up when a photo changes, since a new photo can keep its file name.
  photoVersion: number;
  reload: () => Promise<void>;
  setWorld: (world: World) => void;
  photoChanged: () => void;
};

// A load's value or its error message. The cache keeps a failed load as
// data too, so its error stays on screen while a reload runs.
type Loaded<T> = { value?: T; error?: string };

const settle = <T>(load: Promise<T>): Promise<Loaded<T>> =>
  load.then(
    (value) => ({ value }),
    (e) => ({ error: errorMessage(e) }),
  );

// Kept in the app shell, so the World menus and the Notes character button
// share one copy. The last load stays on screen while a reload runs.
export function usePeople(): PeopleData {
  const client = useQueryClient();
  const people = useQuery({
    queryKey: ["people"],
    queryFn: () => settle(listPeople()),
  });
  const world = useQuery({
    queryKey: ["world"],
    queryFn: () => settle(getWorld()),
  });
  const [photoVersion, setPhotoVersion] = useState(0);

  // Resolves when both loads end. A newer reload cancels an older one,
  // also the first load: invalidating alone reuses a load that has no data
  // yet, which can be from before a write.
  const reload = useCallback(async () => {
    await Promise.all(
      [["people"], ["world"]].map(async (queryKey) => {
        await client.cancelQueries({ queryKey });
        await client.invalidateQueries({ queryKey });
      }),
    );
  }, [client]);

  const setWorld = useCallback(
    (saved: World) => {
      // A reload started before this save must not replace the saved World.
      client.cancelQueries({ queryKey: ["world"] });
      client.setQueryData<Loaded<World>>(["world"], { value: saved });
    },
    [client],
  );
  const photoChanged = useCallback(() => setPhotoVersion((v) => v + 1), []);

  return {
    people: people.data?.value,
    peopleError: people.data?.error,
    world: world.data?.value,
    worldError: world.data?.error,
    photoVersion,
    reload,
    setWorld,
    photoChanged,
  };
}
