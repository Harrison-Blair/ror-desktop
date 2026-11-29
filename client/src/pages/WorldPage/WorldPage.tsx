import { PeopleMenu } from "@/components/menus/PeopleMenu/PeopleMenu";
import type { PeopleData } from "@/components/menus/PeopleMenu/usePeople";
import { WorldMenu } from "@/components/menus/WorldMenu/WorldMenu";
import type { WorldView } from "@/pages/WorldPage/useWorldPage";
import { WorldSettings } from "./WorldSettings";

// The World views. Another tab hides them and stops their effects, and
// their DOM and state stay. The app shell keeps their state in useWorldPage.

export function WorldPageRail({ world }: { world: WorldView }) {
  return (
    <WorldMenu
      section={world.section}
      onSelect={(next) => world.selectSection(next, world.ticket())}
    />
  );
}

export function WorldPageMain({
  world,
  people,
}: {
  world: WorldView;
  people: PeopleData;
}) {
  if (world.section === "settings") {
    return (
      <WorldSettings
        key={world.settingsVersion}
        data={people}
        onDirty={world.setFormDirty}
      />
    );
  }
  return (
    <PeopleMenu
      data={people}
      view={world.peopleView}
      setView={world.setPeopleView}
      prefs={world.prefs}
      setPrefs={world.setPrefs}
      onFormDirty={world.setFormDirty}
    />
  );
}
