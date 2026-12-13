import { Fragment } from "react";

export type Publication = {
  title: string;
  authors: string[];
  venue: string;
  group: "conference" | "workshop" | "preprint";
  award?: string;
  note?: string;
  arxiv?: string;
  link?: string;
};

const SELF = "Z. Li";
const GROUPS = ["conference", "workshop", "preprint"] as const;

function arxivUrl(id: string) {
  return `https://arxiv.org/abs/${id.replace("arXiv:", "")}`;
}

function Authors({ names }: { names: string[] }) {
  return (
    <>
      {names.map((name, i) => {
        const isSelf = name.replace(/\*$/, "") === SELF;
        return (
          <Fragment key={i}>
            {i > 0 && ", "}
            <span className={`whitespace-nowrap ${isSelf ? "font-bold text-foreground" : ""}`}>
              {name}
            </span>
          </Fragment>
        );
      })}
    </>
  );
}

export function PublicationList({
  publications,
  groupTitles,
}: {
  publications: Publication[];
  groupTitles: Record<(typeof GROUPS)[number], string>;
}) {
  return (
    <div className="space-y-8">
      {GROUPS.map((group) => {
        const items = publications.filter((p) => p.group === group);
        if (items.length === 0) return null;
        return (
          <div key={group}>
            <h3 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
              {groupTitles[group]}
            </h3>
            <ul className="space-y-4">
              {items.map((pub) => {
                const href = pub.arxiv ? arxivUrl(pub.arxiv) : pub.link;
                return (
                  <li key={pub.title} className="border-l-2 border-border pl-4">
                    <p className="font-semibold leading-snug">
                      {href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="hover:text-primary hover:underline"
                        >
                          {pub.title}
                        </a>
                      ) : (
                        pub.title
                      )}
                    </p>
                    <p className="text-sm text-muted-foreground mt-1 leading-relaxed">
                      <Authors names={pub.authors} />
                    </p>
                    <p className="text-sm mt-0.5 leading-relaxed">
                      <span className="italic">{pub.venue}</span>
                      {pub.award && (
                        <span className="font-semibold text-primary">{" · "}{pub.award}</span>
                      )}
                      {pub.note && <span className="text-muted-foreground">{" · "}{pub.note}</span>}
                      {pub.arxiv && (
                        <>
                          {" "}
                          <a
                            href={arxivUrl(pub.arxiv)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-primary hover:underline"
                          >
                            [arXiv]
                          </a>
                        </>
                      )}
                      {pub.link && (
                        <>
                          {" "}
                          <a
                            href={pub.link}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-primary hover:underline"
                          >
                            [Project]
                          </a>
                        </>
                      )}
                    </p>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
