namespace Lila.OniOptimization
{
    internal static class ModText
    {
        // ModsScreen looks up both mod.yaml values in Strings. Keep the original
        // label for mod management and use the English metadata as the fallback.
        internal static void Register(KMod.Mod mod, string locale)
        {
            string title, description;
            switch (locale)
            {
                case "zh_klei":
                case "zh":
                case "zh_CN":
                    title = "Lila 缺氧性能优化";
                    description = "减少大地图和后期基地中的重复计算，让镜头移动和操作更流畅。可离线运行，无需 AI 助手，不向存档添加组件。";
                    break;
                case "ko_klei":
                case "ko":
                    title = "Lila 산소 미포함 성능 최적화";
                    description = "대형 맵과 후반 기지에서 중복 처리를 줄여 화면 이동과 조작을 더 부드럽게 합니다. 인터넷 연결이나 AI 도우미가 필요 없으며 저장 파일에 구성 요소를 추가하지 않습니다.";
                    break;
                case "ru_klei":
                case "ru":
                    title = "Lila — оптимизация ONI";
                    description = "Сокращает повторные вычисления на больших картах и в развитых колониях. Камера движется плавнее, игра быстрее реагирует на действия. Не требует интернета или ИИ-помощника и не добавляет компонентов в сохранения.";
                    break;
                default:
                    return;
            }

            Strings.Add(mod.title, title);
            Strings.Add(mod.description, description);
        }
    }
}
