import { ChevronRight } from "lucide-react";

export function ObjectPagination({
  itemCount,
  selectionCount,
  includesHiddenSelection,
  page,
  busy,
  onPrevious,
  onNext,
}: {
  itemCount: number;
  selectionCount: number;
  includesHiddenSelection: boolean;
  page: number;
  busy: boolean;
  onPrevious: () => void;
  onNext?: () => void;
}) {
  return (
    <div className="table-footer">
      <span>
        {itemCount} items on this page <span className="footer-separator">·</span>{" "}
        {selectionCount
          ? `${selectionCount} selected${includesHiddenSelection ? " (includes hidden files)" : ""}`
          : "Folders first"}
      </span>
      <div>
        <button
          type="button"
          className="icon-button"
          aria-label="Previous page"
          disabled={page === 0 || busy}
          onClick={onPrevious}
        >
          <ChevronRight size={15} className="rotate-180" />
        </button>
        <span>Page {page + 1}</span>
        <button
          type="button"
          className="icon-button"
          aria-label="Next page"
          disabled={!onNext || busy}
          onClick={onNext}
        >
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}
