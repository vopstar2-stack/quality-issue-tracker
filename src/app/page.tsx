// 사이트에 접속하면 메일 상황판이 바로 보인다 (상단 링크 바는 layout.tsx가 유지).
export default function HomePage() {
  return (
    <iframe
      title="메일 상황판"
      src="/mail-dashboard.html"
      className="block h-[calc(100dvh-25px)] w-full border-0 bg-white"
    />
  );
}
